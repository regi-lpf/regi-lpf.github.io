# Portfolio
A personal portfolio showcasing my projects, professional experience, and technical interests.

<p align="center">
  <a href="https://regi-lpf.github.io/">Live Portfolio</a> ·
  <a href="https://github.com/regi-lpf">GitHub</a> ·
  <a href="https://www.linkedin.com/in/regi-lpf">LinkedIn</a>
</p>


The portfolio combines three sources of information:
1. **GitHub API**: Repository discovery and metadata retrieval.
2. **LLM enrichment**: Structured analysis of eligible repositories using JSON Schema-constrained outputs.
3. **Manual curation**: Human-defined overrides and featured content take precedence where configured.

Generated information is stored in `data/portfolio.json`, while manual configurations are maintained separately in `data/curation.json`.

```text
GitHub API ──┐
             ├──> Enrichment Pipeline ──> portfolio.json
LLM Provider ┘                                   │
                                                 ├──> Portfolio
Manual Curation ───────────────> curation.json ──┘
```

Project also includes:
- **Automated Updates:** GitHub Actions periodically runs the enrichment pipeline and commits changes to the generated portfolio data.
- **Incremental Processing:** Avoids unnecessary LLM calls by tracking repository changes.
