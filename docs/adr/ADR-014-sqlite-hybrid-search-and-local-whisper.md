# ADR-014 — Busca Híbrida FTS5 + Embeddings em SQLite e Transcrição Local Honesta

- **Status:** Aceito
- **Data:** 2026-12-03
- **Contexto:** A Etapa 5 requer recuperação semântica combinada ao SQLite FTS5 e transcrição local de áudio/vídeo com Whisper, mantendo o SYNAPSE leve, local-first, compatível com Node.js 26 no Windows e sem dependências externas pesadas.
- **Decisão:**
  1. Armazenar vetores densos e normas L2 na tabela SQLite `knowledge_embeddings` (`SqliteSemanticSearchAdapter`), evitando bancos vetoriais externos. Deduplicar por `contentHash`, sinalizar vetores `STALE` e `INCOMPATIBLE` em trocas de modelo/dimensão e aplicar isolamento por `projectId`.
  2. Combinar SQLite FTS5 + similaridade cosseno + recência + afinidade de projeto + proveniência em `HybridKnowledgeSearch`, degradando automaticamente para `FTS_ONLY` quando embeddings locais estão indisponíveis e expondo `matchReasons` por resultado.
  3. Implementar `AudiovisualPipeline` sobre `IAudioTranscriptionProvider` (`whisper.cpp` / `faster-whisper` / `openai-whisper` + `ffmpeg` via `shell: false`), nunca baixando modelos silenciosamente e mantendo distinção rigorosa entre `AUDIOVISUAL_PROCESSED`, `TRANSCRIPT_ANALYZED` e `METADATA_ONLY`.
- **Consequências:** Zero novas dependências de produção; busca híbrida funciona de forma transparente e auditável, preservando o FTS5 mesmo offline.
