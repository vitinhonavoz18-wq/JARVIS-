# JARVIS 3.0 — Personal Life Operating System

Plano em 8 fases. Cada fase só avança quando a anterior está funcionando e testada.
Legenda: ✅ entregue e testado · 🟡 parcial · ⏳ próxima entrega · 🔒 depende de ação/credencial externa

## Entrega 1 (01/12/2026) — Fase 1 completa + núcleo das Fases 2, 3 e 4

| Item | Situação | Onde |
|---|---|---|
| Auditoria do projeto | ✅ | este documento + relatório |
| Banco 3.0 (migration só com adições, reversível) | ✅ | `supabase/migrations/20261201000005_life_os.sql`, `supabase/rollback/20261201000005_down.sql` |
| Isolamento entre usuários e entre empresas (RLS + chaves compostas) | ✅ | `supabase/tests/rls_v3_test.sql` |
| Preservação de dados antigos (notas 2.0 abrem sem perda) | ✅ | teste de banco + navegador |
| Navegação: Início · Minha Vida · JARVIS · Meu Cérebro · Mais | ✅ | `AppShell.tsx`, `More.tsx` |
| **Meu Cérebro 3.0**: áreas (ideias, decisões, estudos, estratégias, documentos, reuniões, conversas, links, financeiro, contatos), tipo e empresa por item | ✅ | `Brain.tsx`, `Notes.tsx` |
| Busca universal híbrida (relevância + sinônimos + tolerância a erro + “mês passado”, “semana passada”, empresa e tipo na frase), com fontes, trechos e “não encontrei” honesto | ✅ local | `core/brain/search.ts` |
| Busca semântica com embeddings (pgvector) | ⏳ | exige Modo Nuvem ativo + chave de IA no servidor |
| Captura inteligente direto no Meu Cérebro (classifica tipo, empresa, projeto, datas, etiquetas) + caixa de Capturas com sugestões | ✅ | `QuickCapture.tsx`, `classify.ts` |
| Compartilhar texto/links de outros apps | ✅ (já existia) | PWA share target |
| Importar PDF/planilha com extração automática | ⏳ | anexos já funcionam no Modo Nuvem; extração na próxima entrega |
| Mapa Neural (registros reais, conexões confirmadas × sugeridas, confirmar/rejeitar, zoom, pinça, filtros, desenho sob demanda) | ✅ | `NeuralMap.tsx`, `graph.ts` |
| Memória com empresa, origem, data, contexto e detecção de valor atualizado/contraditório (a antiga fica no histórico) | ✅ | `core/brain/memory.ts` |
| **Cérebro Empresarial** (ficha, projetos, decisões, documentos, memórias, metas, “Situação atual” com fontes e riscos) | ✅ | `Companies.tsx` |
| **Cofre** (AES‑256‑GCM + PBKDF2 600 mil no aparelho, bloqueio automático, histórico só de inclusão, espera após erros, migração de credenciais de notas com recomendação de troca) | ✅ | `Vault.tsx`, `vaultCrypto.ts` |
| Biometria no Cofre | ⏳ | depende do app nativo (Capacitor) |
| **Guardian**: credenciais nunca vão para a IA (todas as mensagens são filtradas), prévias mascaradas, memória recusa senhas | ✅ | `secrets.ts`, `agent.ts` |
| **Minha Vida**: Roda da Vida (radar atual × desejado, pesos, ocultar, criar áreas) | ✅ | `MyLife.tsx` |
| JARVIS Life Score com metodologia visível e “sem dados” honesto | ✅ | `lifeScore.ts` |
| Vida atual × desejada: diferença, ritmo por mês/semana, plano em marcos mensais | ✅ | `MyLife.tsx` |
| Orçamento mensal (receita, despesa, investimento, dívida, transferência), déficit, saúde financeira com critérios | ✅ | `finance.ts` |
| O Que Fazer Agora (3 ações com motivo) e Radar de Atenção (atrasos, conflitos de agenda, metas fora do ritmo, déficit, credenciais expostas, decisões a revisar) | ✅ | `priorities.ts`, Início e Minha Vida |
| Diário de Decisões (contexto, alternativas, justificativa, expectativa, revisão de resultado com nota) | ✅ | `Decisions.tsx` |

## Próximas entregas recomendadas

1. 🔒 **Destravar a publicação** (token do Supabase no GitHub) — sem isso nada chega ao Modo Nuvem.
2. ⏳ Busca semântica com embeddings + importação de PDF/planilhas com resumo e datas (Fase 2b).
3. ⏳ Onboarding de vida conversacional por voz/texto e hábitos com calendário de consistência (Fase 3b).
4. ⏳ Financeiro completo: contas, cartões, faturas, importação OFX/CSV, visão pessoal × empresarial (Fase 4).
5. ⏳ JARVIS Academy: trilhas, flashcards com revisão espaçada, questionários (Fase 5).
6. ⏳ Ferramentas de voz para os novos módulos (“como está minha vida financeira?”, “registre a decisão…”) (Fase 6).
7. ⏳ Workflows n8n do JARVIS: briefing da manhã, fechamento do dia, revisão semanal, alertas de vencimento (Fase 7).
