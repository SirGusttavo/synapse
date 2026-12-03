# 16 — Research Engine, Knowledge Pipeline (FTS5), Learning Intelligence & Daily Briefing

## 1. Research Engine & YouTube Knowledge Monitor (`src/modules/research-engine/`)

### Sources Registry & Conectores Extensíveis (`SourceConnectorRegistry`)
Tipos suportados na Etapa 4: `RSS`, `ATOM`, `OFFICIAL_DOCS`, `TECH_BLOG`, `GITHUB_REPO` (resolve automaticamente `releases.atom` para repositórios `github.com/<owner>/<repo>`), `YOUTUBE_CHANNEL`, `YOUTUBE_PLAYLIST`, `URL` e `USER_DOCUMENT` (`.md`, `.txt`, `.html`, `.vtt`/`.srt`, `.pdf` local).

### Regras de Integridade do YouTube Knowledge Monitor
- Consome feeds Atom públicos oficiais (`https://www.youtube.com/feeds/videos.xml?channel_id=...` ou `playlist_id=...`) e legendas/transcrições públicas acessíveis quando disponíveis;
- **Diferencia explicitamente `ContentAccessMode`:**
  - `TRANSCRIPT_ANALYZED`: transcrição obtida e processada com preservação de timecodes (`[MM:SS]`); registra explicitamente que frames audiovisuais não foram processados;
  - `METADATA_ONLY`: apenas título, autor, data e descrição pública foram acessíveis; registra limitação explícita e **nunca inventa resumo do vídeo**;
  - `INACCESSIBLE`: bloqueado por HTTP 401/402/403/429, paywall ou CAPTCHA;
  - `AUDIOVISUAL_PROCESSED`: reservado apenas quando há processamento audiovisual real.
- **Nunca contorna DRM, autenticação, paywalls ou CAPTCHAs** e não realiza download indiscriminado de vídeos.

---

## 2. Knowledge Pipeline & SQLite FTS5 (`src/modules/knowledge-pipeline/`)

Fluxo determinístico:
`SOURCE -> DISCOVERY -> FETCH -> NORMALIZATION -> EXTRACTION -> ANALYSIS -> VALIDATION (Zod) -> INDEXING (FTS5) -> KNOWLEDGE ITEM`.

- **Separação rigorosa:** `KnowledgeExtraction` separa `sourceFacts` (evidências extraídas diretamente do conteúdo) de `modelInterpretations` (classificações e pré-requisitos inferidos), preservando `limitations` e `references` (incluindo timecodes quando disponíveis).
- **Deduplicação e Versionamento:** deduplica por `canonical_url` + hash SHA-256 (`content_hash`). Conteúdos inalterados não são reprocessados; alterações em documentos existentes incrementam `version` e gravam histórico em `knowledge_versions`.
- **Busca Local FTS5 + Relações:** sincroniza cada item na tabela virtual `knowledge_fts` (`USING fts5`, ranqueamento BM25) e vincula itens que compartilham conceitos/tecnologias em `knowledge_relations`. A interface `ISemanticSearchAdapter` permite plugar busca semântica futura sem acoplar banco vetorial externo.

---

## 3. Learning Intelligence (`src/modules/learning-intelligence/`)

- **Learning Goals:** objetivos com nível atual autodeclarado, nível desejado, carga horária semanal, prazo opcional e critérios de sucesso.
- **Study Plan Generator:** cria trilhas progressivas com pré-requisitos, objetivos, entregáveis, critérios de avaliação, estimativas explicitamente rotuladas (`isEstimate: true` + `estimateDisclaimer`) e **somente materiais reais** existentes na `Knowledge Library` (nunca fabrica cursos fictícios).
- **Exercise Generator & Correção:** gera exercícios (`CONCEPTUAL`, `SQL`, `PYTHON`, `LOGIC`, `CASE_STUDY`, `PRACTICAL_PROJECT`, `REVIEW`) com palavras-chave esperadas, rubrica e gabarito de referência.
- **Progresso Baseado em Evidências:** distingue `IDENTIFIED`, `CONSULTED`, `STUDIED`, `EXERCISE_STARTED`, `EXERCISE_COMPLETED`, `EVALUATED` e `DEMONSTRATED`. Analisar um vídeo ou artigo marca o conceito apenas como `IDENTIFIED` — nunca como dominado.
- **Adaptive Learning:** quando uma submissão obtém nota `< 70`, marca o módulo como `NEEDS_REVIEW`, insere automaticamente um exercício de revisão focado nas lacunas detectadas e registra o motivo em `learning_adaptations`.

---

## 4. Daily Briefing, Notification Center & Autonomous Knowledge Radar

- **`AutonomousKnowledgeRadar`** (`src/modules/knowledge-radar/radar.ts`): orquestra ponta a ponta `ResearchEngine -> KnowledgePipeline (FTS5) -> LearningIntelligenceEngine -> DailyBriefingService -> NotificationCenter` dentro do modo de autonomia configurado (`OBSERVE` por padrão).
- **`DailyBriefingService`** (`src/modules/briefing/daily-briefing.ts`): gera relatórios consolidados `SYNAPSE — DAILY BRIEFING` com seções `Descobertas`, `Conhecimento`, `Estudos`, `Projetos`, `Oportunidades`, `Atenção Necessária` e `Próximos Passos`, todos com links/IDs verificáveis, histórico pesquisável, comparação entre períodos e exportação Markdown e HTML.
- **`NotificationCenter`** (`src/modules/briefing/notification-center.ts`): notificações persistentes com redaction, prioridades configuráveis e `externalOptIn: false` por padrão.
