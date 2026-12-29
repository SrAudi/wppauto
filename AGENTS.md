---
description: Diretriz permanente do projeto Central de Atendimentos JC (WPP Helpdesk) para orientação inicial pelo Mapa Vivo e manutenção contínua do Mapa e do Guia.
---

# Diretrizes Permanentes do Agente — Central de Atendimentos JC

## 1. Orientação Inicial Obrigatória
Antes de explorar o repositório do zero ou propor alterações em qualquer tarefa neste workspace:
1. Leia **`docs/MAPA_DO_PROJETO.md`** para se guiar inicialmente pela arquitetura, funcionalidades, rotas REST, coleções do Cloud Firestore, permissões RBAC, eventos Socket.IO, módulos de frontend e suítes de testes.
2. Consulte **`docs/GUIA_DO_AGENTE.md`** para comandos do ambiente Windows/PowerShell, invariantes arquiteturais e checklist de verificação.

## 2. Regra de Manutenção Contínua (Obrigatória)
Sempre que você adicionar, alterar, corrigir ou remover:
- funcionalidades ou fluxos de negócio;
- rotas REST, middlewares, canais, serviços ou utilitários;
- coleções/campos do Cloud Firestore ou permissões RBAC;
- eventos Socket.IO ou módulos/seções do frontend;
- workarounds críticos, variáveis de ambiente ou suítes de testes;

você **DEVE atualizar no mesmo ciclo de trabalho**:
- **`docs/MAPA_DO_PROJETO.md`** (refletindo a estrutura e o comportamento reais atuais e atualizando a data de revisão);
- **`docs/GUIA_DO_AGENTE.md`** (mantendo comandos, invariantes, armadilhas conhecidas e checklist sincronizados).

Nunca deixe o Mapa ou o Guia desatualizados em relação ao código.

## 3. Invariantes Rápidas do Projeto
- **PowerShell Windows:** usar `npm.cmd` (em vez de `npm`) e `;` (em vez de `&&`). Git local disponível em `C:\Users\Sraudi\AppData\Local\Programs\Git\cmd\git.exe`.
- **Cloud Firestore:** zero índices compostos — no máximo 1 `where` simples OU 1 `orderBy` simples por query.
- **Segurança/RBAC:** toda rota protegida usa `authenticate` + `authorize(...)`/`ownOrManage(...)`; eventos Socket.IO sensíveis usam `emitToAuthorizedSockets`; nunca expor `.env`, `data/firebase-service-account.json`, `api_key` ou senhas.
- **IA Humanizada:** usar Structured Output + `sanitizeCustomerText`/`_sanitizeClientText` para impedir vazamento de `[[ROUTING_JSON]]`, e manter `limparResultadoChat()` ao trocar de conversa.
- **WhatsApp (Baileys 6.7.24):** preservar o flush guard do `event-buffer` em `src/wa.js` para evitar travamento de `messages.upsert`/`messages.update`.
- **Validação obrigatória após mudanças de código:** rodar `npm.cmd run check` e `npm.cmd test` (e `npm.cmd run build:client` se alterar `src/client/firebase-init.js`).
