import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { generateStructuredSummary as runLlamaCpp } from './providers/llamacpp.js';
import { generateStructuredSummary as runOpenRouter } from './providers/openrouter.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const OUTPUT_PATH = path.resolve(__dirname, '../data/portfolio.json');
const CURATION_PATH = path.resolve(__dirname, '../data/curation.json');

const USERNAME = process.env.GITHUB_USERNAME || 'regi-lpf';
const PROVIDER = (process.env.LLM_PROVIDER || 'llamacpp').toLowerCase();
const GITHUB_TOKEN = process.env.GITHUB_TOKEN || '';

// Repositórios ignorados explicitamente
const IGNORED_REPOS = [`${USERNAME}.github.io`, USERNAME];

// Se quiser curadoria estrita, defina FILTER_TOPIC="portfolio" para incluir apenas repos com essa tag
const FILTER_TOPIC = process.env.FILTER_TOPIC || '';

// Schema rigoroso para extração via LLM
const PROJECT_ANALYSIS_SCHEMA = {
  type: 'object',
  properties: {
    summary: {
      type: 'string',
      description: 'Resumo técnico objetivo em português (máximo 2 frases) explicando o problema resolvido e o propósito do projeto.'
    },
    highlight: {
      type: 'string',
      description: 'Um destaque arquitetural ou técnico específico extraído do README/stack (máximo 12 palavras). Ex: "API REST com Spring Boot, JWT e testes de integração".'
    },
    tags: {
      type: 'array',
      items: { type: 'string' },
      description: 'Lista de 2 a 4 tecnologias ou conceitos principais (ex: ["Java", "Spring Boot", "React", "Docker"]).'
    }
  },
  required: ['summary', 'highlight', 'tags'],
  additionalProperties: false
};

export function classifyRepoForEnrich(repo, state) {
  const {
    skipEnrichSet,
    skipCuratedSet,
    hiddenSet,
    previousProjectsMap,
    previousGeneratedAt,
    force
  } = state;

  if (skipCuratedSet.has(repo.name)) {
    return {
      action: 'skip-curated',
      prev: previousProjectsMap.get(repo.name) || null
    };
  }

  if (skipEnrichSet.has(repo.name) || hiddenSet.has(repo.name)) {
    return { action: 'skip-list' };
  }

  const prev = previousProjectsMap.get(repo.name);
  if (prev) {
    const pushedMs = Date.parse(repo.pushed_at || 0);
    const prevMs = Date.parse(prev.updatedAt || 0);
    if (!force && pushedMs <= prevMs) {
      return { action: 'cache', prev };
    }
    return { action: 'analyze-update', prev };
  }

  if (!force && previousGeneratedAt) {
    const pushedMs = Date.parse(repo.pushed_at || 0);
    const globalMs = Date.parse(previousGeneratedAt);
    if (pushedMs <= globalMs) {
      return { action: 'skip-and-record' };
    }
  }

  return { action: 'analyze-new' };
}

async function readJsonOrNull(filePath) {
  try {
    const raw = await fs.readFile(filePath, 'utf-8');
    return JSON.parse(raw);
  } catch {
    return null;
  }
}

function githubHeaders() {
  const headers = {
    'Accept': 'application/vnd.github+json',
    'User-Agent': 'regi-lpf-portfolio-enricher'
  };
  if (GITHUB_TOKEN) {
    headers['Authorization'] = `Bearer ${GITHUB_TOKEN}`;
  }
  return headers;
}

async function fetchRepos() {
  const res = await fetch(`https://api.github.com/users/${USERNAME}/repos?sort=updated&per_page=100`, {
    headers: githubHeaders()
  });
  if (!res.ok) throw new Error(`Erro ao listar repositórios: ${res.status}`);
  const repos = await res.json();

  return repos.filter(repo => {
    if (repo.fork || repo.private || IGNORED_REPOS.includes(repo.name)) return false;
    if (FILTER_TOPIC && !(repo.topics || []).includes(FILTER_TOPIC)) return false;
    return true;
  });
}

async function fetchReadme(repoName) {
  try {
    const res = await fetch(`https://api.github.com/repos/${USERNAME}/${repoName}/readme`, {
      headers: {
        ...githubHeaders(),
        'Accept': 'application/vnd.github.raw+json'
      }
    });
    if (!res.ok) return '';
    const text = await res.text();
    // Limita a 4000 caracteres para caber com folga no contexto de modelos locais menores
    return text.slice(0, 4000);
  } catch {
    return '';
  }
}

async function analyzeRepo(repo, readme, providerFn) {
  const messages = [
    {
      role: 'system',
      content: [
        'Você é um engenheiro de software sênior escrevendo descrições técnicas concisas para um portfólio.',
        'Regras estritas:',
        '- Escreva em português do Brasil.',
        '- Seja direto, técnico e factual. Evite adjetivos promocionais como "incrível", "inovador" ou "robusto".',
        '- Não mencione status de deploy ou repositório (ex: evite "O projeto está implantado", "Sem deploy", "Repositório desatualizado").',
        '- Baseie-se estritamente nos metadados e no README fornecidos.'
      ].join('\n')
    },
    {
      role: 'user',
      content: JSON.stringify({
        name: repo.name,
        description: repo.description || '',
        primaryLanguage: repo.language || '',
        topics: repo.topics || [],
        hasDeploy: Boolean(repo.homepage),
        readmeExcerpt: readme || 'README não disponível.'
      })
    }
  ];

  return await providerFn(messages, PROJECT_ANALYSIS_SCHEMA);
}

function syncSavedEntry(prev, repo) {
  return {
    ...prev,
    repoUrl: repo.html_url,
    deployUrl: repo.homepage || prev.deployUrl || null
  };
}

async function main() {
  const force = process.argv.includes('--force');
  const runStartedAt = new Date().toISOString();
  console.log(`Iniciando enriquecimento via provedor: ${PROVIDER}${force ? ' (--force)' : ''}`);

  const curation = (await readJsonOrNull(CURATION_PATH)) || {
    featured: [],
    overrides: {},
    hidden: [],
    skipEnrich: [],
    skipEnrichCurated: []
  };
  if (!Array.isArray(curation.skipEnrich)) curation.skipEnrich = [];
  if (!Array.isArray(curation.skipEnrichCurated)) curation.skipEnrichCurated = [];
  if (!Array.isArray(curation.hidden)) curation.hidden = [];

  const previousPortfolio = (await readJsonOrNull(OUTPUT_PATH)) || null;
  const previousGeneratedAt = previousPortfolio?.generatedAt || null;
  const previousProjects = Array.isArray(previousPortfolio?.projects) ? previousPortfolio.projects : [];
  const previousProjectsMap = new Map(previousProjects.filter(p => p && p.name).map(p => [p.name, p]));

  const skipEnrichSet = new Set(curation.skipEnrich);
  const skipCuratedSet = new Set(curation.skipEnrichCurated);
  const hiddenSet = new Set(curation.hidden);

  const providerFn = PROVIDER === 'openrouter' ? runOpenRouter : runLlamaCpp;
  const repos = await fetchRepos();

  console.log(`${repos.length} repositório(s) elegível(is) encontrado(s).`);
  const enrichedProjects = [];
  let curationChanged = false;
  let llmAnalysesCount = 0;

  for (const repo of repos) {
    const decision = classifyRepoForEnrich(repo, {
      skipEnrichSet,
      skipCuratedSet,
      hiddenSet,
      previousProjectsMap,
      previousGeneratedAt,
      force
    });

    if (decision.action === 'skip-curated') {
      console.log(`Pulando ${repo.name} (em skipEnrichCurated)`);
      if (decision.prev) {
        enrichedProjects.push(syncSavedEntry(decision.prev, repo));
      }
      continue;
    }

    if (decision.action === 'skip-list') {
      console.log(`Pulando ${repo.name} (em skipEnrich)`);
      continue;
    }

    if (decision.action === 'cache') {
      console.log(`Mantendo ${repo.name} (sem commits novos desde ${decision.prev.updatedAt})`);
      enrichedProjects.push(syncSavedEntry(decision.prev, repo));
      continue;
    }

    if (decision.action === 'skip-and-record') {
      if (!skipEnrichSet.has(repo.name) && !skipCuratedSet.has(repo.name)) {
        curation.skipEnrich.push(repo.name);
        skipEnrichSet.add(repo.name);
        curationChanged = true;
      }
      console.log(`Pulando ${repo.name} (sem commit após ${previousGeneratedAt} -> adicionado a skipEnrich)`);
      continue;
    }

    process.stdout.write(`Analisando ${repo.name}... `);
    try {
      const readme = await fetchReadme(repo.name);
      const analysis = await analyzeRepo(repo, readme, providerFn);

      enrichedProjects.push({
        name: repo.name,
        summary: analysis.summary,
        highlight: analysis.highlight,
        tags: analysis.tags,
        repoUrl: repo.html_url,
        deployUrl: repo.homepage || null,
        updatedAt: repo.pushed_at,
        analyzedAt: runStartedAt
      });
      llmAnalysesCount++;
      console.log('OK');
    } catch (err) {
      console.log(`FALHA (${err.message})`);
      if (decision.prev) {
        enrichedProjects.push(syncSavedEntry(decision.prev, repo));
      } else {
        enrichedProjects.push({
          name: repo.name,
          summary: repo.description || 'Repositório público no GitHub.',
          highlight: null,
          tags: repo.language ? [repo.language] : [],
          repoUrl: repo.html_url,
          deployUrl: repo.homepage || null,
          updatedAt: repo.pushed_at
        });
      }
    }
  }

  if (curationChanged) {
    await fs.writeFile(CURATION_PATH, `${JSON.stringify(curation, null, 2)}\n`, 'utf-8');
    console.log(`Curadoria atualizada em: ${CURATION_PATH}`);
  }

  // Ordena priorizando projetos que possuem URL de deploy
  enrichedProjects.sort((a, b) => Boolean(b.deployUrl) - Boolean(a.deployUrl));

  const projectsChanged = JSON.stringify(enrichedProjects) !== JSON.stringify(previousProjects);
  if (force || !previousGeneratedAt || llmAnalysesCount > 0 || projectsChanged) {
    const outputPayload = {
      generatedAt: runStartedAt,
      provider: PROVIDER,
      projects: enrichedProjects
    };

    await fs.writeFile(OUTPUT_PATH, `${JSON.stringify(outputPayload, null, 2)}\n`, 'utf-8');
    console.log(`\nArquivo salvo com sucesso em: ${OUTPUT_PATH} (${llmAnalysesCount} análise(s) via LLM)`);
  } else {
    console.log('\nNenhuma alteração relevante em data/portfolio.json; arquivo mantido intacto.');
  }
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  main().catch(err => {
    console.error('Erro fatal no pipeline:', err);
    process.exit(1);
  });
}
