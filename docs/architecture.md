# Arquitetura Conceitual — SYNAPSE

[← Voltar ao README](../README.md)

## Organização em 6 Camadas

O núcleo do SYNAPSE é estruturado em camadas estritamente acíclicas, onde cada camada depende apenas das camadas inferiores:

1. **Interfaces:** CLI, Local API (`127.0.0.1` REST + SSE), Workspace UI e servidor MCP STDIO.
2. **Runtime:** composição de dependências, isolamento de escopo por projeto e ciclo de vida.
3. **Módulos de Domínio:** execução unificada de IA, orquestração multiagente, governança de ferramentas, WorkEngine, memória, busca semântica e integrações.
4. **Persistência:** SQLite local em modo WAL com migrations versionadas e repositórios transacionais.
5. **Configuração:** validação estrita de schemas e defaults seguros (*local-first*).
6. **Kernel Puro:** tipos de domínio, hierarquia de erros, EventBus e máquinas de estado sem dependências externas.

## Princípios de Engenharia

- **Tipagem estrita e validação de fronteira:** entradas externas são validadas antes de atingir o domínio.
- **Grafo acíclico verificado automaticamente:** auditoria contínua garante zero dependências circulares entre módulos e pureza absoluta da camada kernel.
- **Execução canônica:** seleção de modelos, políticas, orçamento e auditoria convergem em um único plano de execução governado.
