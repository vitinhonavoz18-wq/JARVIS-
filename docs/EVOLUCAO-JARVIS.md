# Evolução do JARVIS

## Auditoria técnica

O frontend usa React, Vite e TypeScript. O modo local mantém dados no navegador. Supabase fornece autenticação, banco com RLS e funções de servidor para execução na nuvem. A PWA pode ser empacotada com Capacitor. O checkout não inclui os projetos Android e iOS gerados. O site usa um Worker estático, e o gateway de automações roda no Supabase.

| Prioridade | Achado | Impacto | Esforço | Resultado |
|---|---|---|---|---|
| P0 | Confirmações aceitavam qualquer frase iniciada por “sim” | Execuções acidentais | Baixo | Respostas completas são exigidas |
| P0 | Modelo podia propor ou executar ferramentas durante análise de documento | Ações induzidas por conteúdo externo | Médio | Ferramentas desabilitadas durante a análise |
| P1 | Requisições de voz em andamento escapavam da interrupção | Áudio após interrupção e comandos concorrentes | Médio | Cancelamento durante download e reprodução |
| P1 | Contexto de preferências e histórico podia ser maior que o necessário | Privacidade, latência e tokens | Baixo | Seleção lexical, limite de tamanho e carregamento só para a IA |
| P1 | Funções de automação dependiam do JSR para rodar testes | CI vulnerável a indisponibilidade adicional | Baixo | Asserções nativas de Node compatíveis com Deno |
| P1 | Diagnóstico do aparelho e estado offline do núcleo ausentes | Experiência móvel incompleta | Médio | Diagnóstico local e estado offline em repouso |
| P1 | Faltavam alertas configuráveis de agenda e tarefas | Menor utilidade no dia a dia | Médio | Quatro níveis, horários silenciosos e avisos sem repetição no mesmo dia neste navegador |
| P1 | O planejamento por período considerava o dia inteiro | Sugestões fora da janela pedida | Baixo | Limites de manhã e tarde na agenda |
| P2 | Caminho inválido podia gerar exceção no Worker | Erro sem resposta controlada | Baixo | Resposta 400 e cabeçalhos de segurança |
| P2 | Automações e publicação dependem de acessos a serviços | Validação externa incompleta | Médio | Testes locais disponíveis. Validação em contas reais pendente |

A base já tem modos gráficos adaptativos, carregamento preguiçoso, descarte de recursos WebGL, preferências de voz, memória editável, limites de iterações de IA, workflows de referência e controles de acesso no banco. A auditoria por código encontrou esses mecanismos. Medições comparáveis de memória, energia e latência ainda exigem ensaios em aparelhos reais. A proatividade local e o diagnóstico não usam chamadas pagas. O consumo de serviços existentes depende do plano, volume e modelos configurados. Os testes locais não geram uma estimativa de fatura de produção.

## Uso e reversão

- Abra **Dispositivo** pelo menu ou cabeçalho móvel. Diga “Jarvis, como está meu celular?” no chat para consultar o relatório. Os dados do comando ficam no histórico da conversa. A estimativa de armazenamento se refere à cota da origem do app. A rede detectada pelo navegador não garante que um serviço específico esteja acessível.
- Em **Configurações → Notificações**, selecione a proatividade. O nível importante sinaliza conflitos. O equilibrado acrescenta compromissos próximos. O avançado acrescenta tarefas atrasadas. Os horários silenciosos usam o fuso do perfil e se aplicam a esses alertas. Lembretes agendados mantêm seu próprio comportamento.
- Para validar n8n, conecte uma instância de teste pelo Automation Studio com credenciais mantidas no servidor. Comece por consulta de workflow e execução sem efeitos externos. Para auditar ou publicar na Cloudflare, é necessário acesso ao Worker correspondente e ao ambiente de teste. O código local não modifica as contas.
- Esta etapa não inclui migração de banco. Para reverter código, reverta os commits da etapa e gere novamente o build. Para desativar apenas a proatividade, selecione **Somente quando solicitado**. A publicação e qualquer reversão de implantação dependem do acesso ao ambiente correspondente.

## Oportunidades adicionais

| Oportunidade | Impacto | Esforço | Dependência | Custo adicional |
|---|---|---|---|---|
| Restaurar exportação com prévia e validação | Alto | Médio | Formato de backup versionado | Nenhum serviço |
| Desfazer alterações recentes | Alto | Alto | Operações reversíveis e histórico | Nenhum serviço |
| Deduplicar execuções no banco por chave do cliente | Alto | Alto | Migração e testes concorrentes | Armazenamento |
| Retomar planos interrompidos | Alto | Alto | Estado durável e cancelamento | Armazenamento |
| Fazer triagem pessoal da captura universal | Alto | Médio | Taxonomia e critérios do usuário | Nenhum serviço |
| Resumir os motivos de um alerta | Médio | Baixo | Links para registros de origem | Nenhum serviço |
| Retomar a rotina após reconexão | Alto | Alto | Fila local e resolução de conflitos | Armazenamento |
| Exportar compromissos para ICS | Médio | Médio | Regras de calendário e fuso | Nenhum serviço |
| Colar ou compartilhar um documento direto no chat | Alto | Médio | PWA e plugins nativos | IA por uso |
| Revisar permissões e conexões em uma tela | Alto | Médio | Estado do navegador e do servidor | Nenhum serviço |
| Medir latência de comandos por etapa | Alto | Médio | Métricas locais e consentimento para envio | Conforme retenção |
| Validar voz com aparelhos reais e ruído ambiente | Alto | Médio | Android, iOS, microfones e consentimento | Dispositivos de teste |
| Gerar regras de proatividade com prévia | Alto | Alto | Contrato de rotinas agendadas | Conforme volume |
| Sugerir bloco de foco em janelas livres | Alto | Médio | Agenda, tarefas e duração disponível | Nenhum serviço |
| Usar lembretes por localização quando autorizados | Médio | Alto | Geofencing nativo e permissões | Conforme plataforma |
| Agrupar falhas de automação por causa | Alto | Médio | Erros estruturados e retenção no n8n | Conforme volume |
| Mostrar gastos de IA por projeto | Médio | Médio | Identificador de projeto e tabela de uso | Conforme volume |
