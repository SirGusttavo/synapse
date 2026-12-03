# ADR-011 — Knowledge Store Local com SQLite FTS5 e Pesquisa Respeitosa

- **Status:** Aceito
- **Data:** 2026-12-03
- **Contexto:** Etapa 4 — Autonomous Operations & Knowledge Intelligence

## Contexto

O `MemoryStore` (Etapa 2) armazena memórias contextuais curtas por projeto para o `ContextBridge`. Documentos técnicos, artigos, releases e transcrições de vídeo possuem volume, versionamento, deduplicação por URL/hash e requisitos de busca textual distintos, mas não justificam a introdução de bancos vetoriais ou dependências externas pesadas.

## Decisão

1. Manter o `MemoryStore` intacto para memórias de projeto e criar um armazenamento dedicado de conhecimento (`knowledge_items`, `knowledge_versions`, `knowledge_relations` + tabela virtual `knowledge_fts USING fts5`, Migration `009`) aproveitando o suporte nativo a FTS5 no `node:sqlite` do Node.js 26.
2. Definir a interface `ISemanticSearchAdapter` para futura expansão semântica opcional.
3. Impor no `ResearchEngine` e no `YouTubeMonitorConnector` transparência estrita de acesso (`METADATA_ONLY`, `TRANSCRIPT_ANALYZED`, `DOCUMENT_TEXT`, `INACCESSIBLE`), proibindo contorno de DRM/paywalls/CAPTCHAs e proibindo fabricação de resumos quando transcrições não estão acessíveis.

## Consequências

- **Positivas:** busca full-text ranqueada por BM25 com zero dependências adicionais, rastreabilidade completa de fontes/versões e integridade factual verificável.
- **Limitações conhecidas:** PDFs escaneados/comprimidos sem texto em claro são sinalizados como `METADATA_ONLY` com limitação registrada até integração opcional futura de parser PDF.
