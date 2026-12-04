# 17 — Local AI Intelligence, Audiovisual Studio & Semantic Hybrid Search

## 1. Local AI Intelligence & Provider Router (`src/modules/agent-gateway/provider-router.ts`)

O `ProviderRouter` introduz roteamento orientado por perfil de tarefa (`ModelTaskProfile`) sobre provedores locais (`OllamaProvider` e `OpenAICompatibleProvider`), preservando a estratégia determinística offline como fallback confiável e bloqueando qualquer fallback silencioso para APIs pagas (`allowPaidProviders = false` por padrão).

### Perfis suportados (`ModelTaskProfile`)
- `CLASSIFICATION` — classificação de intenções e triagem rápida com saída estruturada JSON.
- `STRUCTURED_EXTRACTION` — extração de conhecimento validada por Zod (`KnowledgeExtractionSchema`).
- `SUMMARIZATION` — resumos executivos/detalhados e síntese de transcrições.
- `COMPLEX_PLANNING` — geração de `WorkPlan` assistida por LLM local (com janela mínima de contexto e validação DAG).
- `CODE_ANALYSIS` — prioriza modelos especializados em código (`coder`, `deepseek`, `qwen-coder`, `starcoder`) quando instalados.
- `EXERCISE_GENERATION` — elaboração pedagógica de exercícios e rubricas.
- `DEEP_RESEARCH` — comparação e consolidação de múltiplas fontes.
- `EMBEDDINGS` — seleção automática de modelos vetoriais locais (`nomic-embed-text`, `bge-*`, `mxbai-embed*`, `minilm`, `e5`).

### Streaming, Cancelamento e Telemetria Real
- `OllamaProvider.streamChat()` (NDJSON sobre `/api/chat`) e `OpenAICompatibleProvider.streamChat()` (SSE sobre `/v1/chat/completions`) transmitem tokens progressivamente via evento `llm:stream` no SSE local e respeitam `AbortSignal` + cancelamento explícito por `streamId` (`POST /api/intelligence/streams/:id/cancel`).
- Toda execução grava telemetria real em `model_telemetry` (Migration `012`): latência, taxa de sucesso, taxa de JSON inválido (`invalidOutput`), cancelamentos e tokens consumidos. Nenhuma métrica é fabricada.

### Guardrails no `CommandAnalyzer` e `Planner`
- **`LlmAssistedCommandAnalysisStrategy`**: o modelo local nunca executa ferramentas diretamente; padrões destrutivos ou mutantes sofrem escalonamento obrigatório de risco (`CRITICAL`/`HIGH`) e exigem aprovação humana explícita.
- **`LlmAssistedPlanStrategy`**: toda saída passa por `WorkPlanSchema` (Zod) + detecção de ciclos DAG (DFS), e o sistema impede o modelo de remover `hasSideEffects` ou `requiresApproval` de tarefas mutantes.

---

## 2. Audiovisual Intelligence & Whisper Local (`src/modules/audiovisual/`)

### Detecção Real de Ambiente (`AudioEnvironmentInspector`)
- Inspeciona localmente `ffmpeg`, `ffprobe`, `whisper.cpp` (`whisper-cli`), `faster-whisper` (módulo Python) e `openai-whisper`, além do catálogo de pesos (`tiny`, `base`, `small`, `medium`, `large-v3`) em `.synapse/models/whisper/`.
- **Nunca realiza download silencioso de modelos grandes:** exibe tamanho aproximado em disco e requisitos de RAM/VRAM antes de qualquer ação do operador.

### Pipeline Audiovisual (`AudiovisualPipeline`)
- Valida formatos (`mp3`, `wav`, `mp4`, `webm`, `m4a`, `ogg`, `flac`), tamanho máximo (`ResourceManager`) e deduplicação por hash SHA-256 (`media_assets`, Migration `013`).
- Extrai áudio WAV 16 kHz mono via `ffmpeg` quando necessário, transcreve com `LocalWhisperTranscriptionProvider` (`shell: false`, timeout e `AbortSignal`), preserva timestamps reais (`HH:MM:SS`) e marca segmentos inaudíveis (`[inaudible]`) com status `PARTIAL`.
- Gera `AudioContentAnalysis` (resumo executivo/detalhado, tópicos, conceitos, tecnologias, exemplos, aplicações práticas, perguntas de compreensão, sugestões de estudo e capítulos com timestamps reais) e indexa automaticamente no `KnowledgePipeline` (FTS5 + busca híbrida).
- **Honestidade de proveniência:** diferencia rigorosamente `AUDIOVISUAL_PROCESSED` (decodificação de áudio local real), `TRANSCRIPT_ANALYZED` (legendas/transcrições autorizadas) e `METADATA_ONLY`. Nunca contorna DRM, paywalls, CAPTCHAs ou termos de plataformas.

---

## 3. Semantic Knowledge & Hybrid Search (`src/modules/semantic-knowledge/`)

### Armazenamento Vetorial Local em SQLite (Migration `014`)
- `SqliteSemanticSearchAdapter` implementa `ISemanticSearchAdapter` armazenando vetores densos e normas L2 pré-computadas na tabela `knowledge_embeddings` no próprio SQLite local — sem exigir banco vetorial externo.
- Deduplicação por `contentHash` + `model`; alteração de conteúdo marca o vetor como `STALE`; troca de modelo ou dimensão marca vetores antigos como `INCOMPATIBLE` para reindexação limpa.
- Isolamento estrito por `projectId`: documentos privados de um projeto nunca vazam em consultas de outro projeto.

### Busca Híbrida (`HybridKnowledgeSearch`) e `ContextBridge`
- Combina SQLite FTS5 (BM25 normalizado) + similaridade cosseno local + recência + afinidade de projeto + bônus de proveniência verificada, com pesos configuráveis persistidos em `semantic_search_config`.
- Cada resultado inclui `matchReasons` transparentes explicando *por que* o documento foi recuperado.
- Quando nenhum provedor de embeddings local está disponível, degrada automaticamente para `FTS_ONLY` sem falhar.
- `ContextBridge.buildContextWithKnowledge()` integra a recuperação híbrida mantendo orçamento `maxChars` e rastreabilidade única no Context Inspector.

---

## 4. Instalação de Dependências Locais (Opcional) & Troubleshooting

- **Ollama (LLM local + Embeddings):** instale em `https://ollama.com`, execute `ollama pull llama3.2:3b` e `ollama pull nomic-embed-text`, depois cadastre `http://127.0.0.1:11434` em **Providers**.
- **Whisper Local + FFmpeg (Windows):** instale `ffmpeg` no `PATH` e `whisper.cpp` (`whisper-cli.exe`) ou `pip install faster-whisper`, coloque o peso desejado (ex.: `ggml-base.bin`) em `.synapse/models/whisper/` e valide com `synapse media env`.
- **Diagnóstico unificado:** execute `synapse diagnostics` ou consulte a tela **System & Goals** na Workspace UI.
