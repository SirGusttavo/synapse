# Política de Segurança — SYNAPSE

## Postura de Segurança

O SYNAPSE adota arquitetura **Local-First & Fail-Closed**:
- API local vinculada estritamente a `127.0.0.1`.
- Provedores externos pagos bloqueados por padrão (`allowPaidProviders: false`).
- Aprovação exclusivamente humana para operações classificadas como `HIGH` ou `CRITICAL`.
- Credenciais armazenadas exclusivamente no cofre do sistema operacional, nunca em texto plano.
- Auditoria *append-only* com redação automática de segredos.

## Relato Responsável

Caso identifique qualquer questão de segurança na documentação pública, nos diagramas ou em futuras interfaces públicas do projeto, entre em contato de forma privada pelo e-mail disponibilizado no perfil GitHub (`SirGusttavo`) antes de qualquer divulgação pública.
