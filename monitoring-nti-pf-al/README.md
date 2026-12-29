# NTIBIX — Monitoramento e Observabilidade

Painel de monitoramento e observabilidade desenvolvido com React, Node.js,
Express e MySQL/MariaDB. O banco do Zabbix é usado somente para leitura das
métricas; um banco próprio armazena as configurações, contas e sessões.

## Acesso e grupos

Crie explicitamente o primeiro administrador antes de iniciar a aplicação. O
usuário e a senha são informados no terminal e a senha não é exibida durante a
digitação. As senhas são armazenadas como hashes scrypt; os usuários e as sessões
nunca são compartilhados com o banco do Zabbix.

Entre pela rota `#/login`. Administradores têm acesso total e gerenciam
contas; moderadores podem adicionar indicadores e seções e mover cards, mas não
podem excluir nem editar conteúdo existente, configurações globais,
proprietário ou visibilidade dos painéis; visualizadores acessam os painéis
públicos, os seus próprios e os atribuídos pelo administrador, e podem criar,
editar e excluir os painéis que criaram. O acesso à API também é protegido por
sessão, não apenas pela interface. As sessões expiram após oito horas e
continuam válidas após reinicializações do servidor. O arquivo local
`data/sessions.json` contém apenas hashes dos tokens das sessões ativas.

Cada painel tem visibilidade **Público** (todos os usuários autenticados o
veem) ou **Privado** (somente o criador, o administrador e os usuários que o
administrador atribuir). O dono do painel e o administrador podem alternar a
visibilidade a qualquer momento pelo botão de cadeado/globo na biblioteca de
painéis; a atribuição legada `dashboardIds` por usuário continua valendo como
permissão adicional sobre painéis privados.

## Requisitos

- Node.js 22 ou superior
- Conta MySQL/MariaDB dedicada para a aplicação, com acesso ao banco
  `monitoring_nti`
- Conta MySQL/MariaDB do Zabbix com permissão `SELECT` nas tabelas `hosts`,
  `items`, `history` e `history_uint`
- A API precisa alcançar o servidor de banco na porta configurada

## Configuração local

Na pasta `monitoring-nti-pf-al`, instale as dependências e crie o arquivo local
de configuração:

```bash
npm install
cp .env.example .env
```

Edite `.env` com os dados de acesso do banco do Zabbix (`DB_*`) e do banco da
aplicação (`APP_DB_*`). Eles são conexões independentes: mantenha o banco do
Zabbix com permissão somente de leitura e use uma conta própria da aplicação
com acesso apenas ao schema `monitoring_nti`. Não use `root` na aplicação.
O `.env` é ignorado pelo Git; não coloque credenciais no repositório.

Crie o banco e a conta dedicada uma única vez, usando um administrador do
MySQL/MariaDB. Gere uma senha forte exclusiva e informe-a em `APP_DB_PASSWORD`:

```sql
CREATE DATABASE monitoring_nti CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;
CREATE USER 'nti'@'192.168.65.1' IDENTIFIED BY 'SUBSTITUA_POR_UMA_SENHA_FORTE';
GRANT SELECT, INSERT, UPDATE, DELETE, CREATE, INDEX
  ON monitoring_nti.* TO 'nti'@'192.168.65.1';
```

O host na conta MySQL é o endereço de origem visto pelo servidor do banco, não
o endereço do banco definido em `APP_DB_HOST`. Ajuste-o para o IP da API no seu
ambiente; evite liberar a conta com host `%`.

Na primeira inicialização, a aplicação cria as tabelas necessárias e importa
`data/dashboard.json`, `data/users.json` e `data/sessions.json` caso existam e
as tabelas correspondentes ainda estejam vazias. Os arquivos originais não são
apagados automaticamente: mantenha um backup até confirmar a migração.
`APP_DATA_DIR` pode apontar para a pasta desses JSONs se ela não estiver em
`data/` no diretório de execução.

Crie as tabelas do banco da aplicação e, em seguida, a conta administrativa
inicial:

```bash
npm run db:migrate
npm run create-admin
```

O comando `create-admin` pede usuário, senha e confirmação no terminal; escolha
uma senha de 8 a 200 caracteres. Ele só cria uma conta quando ainda não existe
um administrador ativo. Se houver usuários legados em `data/users.json` e o
banco estiver vazio, ele importa essas contas e acrescenta um administrador
quando necessário. Depois que houver um administrador, novas contas continuam
sendo gerenciadas pela interface do sistema.

Inicie a API e o Vite juntos:

```bash
npm run dev
```

Abra o endereço local informado pelo Vite (normalmente
`http://localhost:5173`). O proxy encaminha `/api` para a API Express na porta
`3001`.

Verifique as conexões SQL do Zabbix e da aplicação em
`http://localhost:3001/api/health`.
`/api/dashboard` retorna dados ICMP, dos servidores e dos nobreaks. O painel atualiza
automaticamente a cada 30 segundos. Para reduzir a carga no banco do Zabbix, a API
mantém o snapshot do dashboard e as consultas de histórico em memória por 5 segundos:
vários clientes que atualizam no mesmo intervalo compartilham a mesma consulta. Se o
banco do Zabbix ficar indisponível por pouco tempo, a API responde com o último
snapshot (marcado como `stale`) em vez de derrubar os painéis. As métricas do snapshot
são lidas em duas fases: primeiro os itens selecionados (tabela `items`, pequena) e
depois o último valor de cada item pela chave primária de `history`/`history_uint`.
Com a lista de itemids explícita, o otimizador aplica acesso direto no índice,
evitando o sorteio (filesort) sobre centenas de milhões de linhas que subqueries
correlacionadas causavam nas tabelas de histórico.
Hosts ativos `NOBREAK-*` com o item `upsBatteryCharge` também aparecem em
**Nobreaks**, com bateria, carga, autonomia, temperatura, alimentação e
descrições dos triggers ativos do Zabbix.

## Rede e implantação

Durante o desenvolvimento, a API escuta apenas em `127.0.0.1`. Para uma
implantação dentro da rede interna, configure `API_HOST=0.0.0.0` e limite a porta
da API no firewall aos clientes autorizados. Não exponha a porta MySQL à rede
inteira; permita somente a origem da API e mantenha a conta SQL em leitura.

Em produção, compile o frontend com `npm run build` e inicie apenas a API com
`npm start`: quando a pasta `dist/` existir, a API serve o painel compilado junto
com os endpoints, e as respostas JSON são comprimidas (gzip/brotli) quando o
navegador aceita compressão.

## Personalização do painel

O modo **Editar painel** permite criar, renomear e remover seções, adicionar ou
remover cartões de equipamentos e arrastá-los para reordenar ou mover entre
seções do mesmo tipo. As seções iniciais são **INFRAESTRUTURA - ATIVOS DE REDE**,
**APLICAÇÕES PRINCIPAIS PF** e **INFRAESTRUTURA - SERVIDORES**.

Também é possível criar uma seção **Consumo de dados e tráfego** em qualquer
painel e incluir nela gráficos de itens numéricos do Zabbix. Cada gráfico pode
acompanhar períodos de 15 minutos, 1 hora, 3 horas, 6 horas, 1 dia, 7 dias ou
30 dias (mensal); os períodos mais longos são resumidos em até 300 amostras
para preservar a leitura do histórico sem sobrecarregar o painel.
Também é possível criar uma seção **Nobreaks (energia e autonomia)** para exibir
os cards dos nobreaks monitorados pelo Zabbix.

Painéis novos começam vazios. Em **Adicionar indicador**, selecione primeiro um
equipamento do Zabbix e depois um de seus itens numéricos; listas grandes são
carregadas em páginas. Os indicadores podem ser renomeados, redimensionados e
reorganizados. No modo de edição, arraste a alça no canto inferior dos gráficos,
indicadores e cards de hosts para ajustar largura e altura; o tamanho fica salvo
no painel. Taxas de bits, taxas de bytes, quantidades de bytes e durações
são exibidas em unidades legíveis, sem alterar os valores armazenados no Zabbix.
Os históricos dos indicadores são consultados em lotes para reduzir chamadas à
API e ao banco de dados.
Também é possível adicionar um widget **Câmera ao vivo** usando uma URL HTTP ou
HTTPS de imagem/MJPEG, no topo do painel ou dentro de qualquer seção; o endereço,
a posição e o título são salvos junto com o painel. O navegador pode bloquear
transmissões HTTP quando o próprio painel é servido por HTTPS.
O tipo **Monitoramento de nobreak** permite selecionar um host UPS descoberto no
Zabbix e exibe no painel o mesmo card de bateria, carga, autonomia, temperatura e
problemas ativos da página **Nobreaks**.

Ao criar um painel, escolha **Geral** ou **Rede**. O tipo **Rede** começa vazio
e permite adicionar indicadores de disponibilidade (item com `1 = UP` e
`0 = DOWN`) e gráficos temporais com até oito itens do mesmo equipamento e da
mesma unidade. A queda fica vermelha; a recuperação aparece como
**RECUPERANDO** por 30 segundos antes de ficar verde. Três ou mais mudanças de
estado em cinco minutos são indicadas como **OSCILANDO** em amarelo. Amostras
ausentes por mais de três minutos aparecem como **SEM DADOS**.

Crie quantos painéis do tipo **Mapa** precisar; cada mapa mantém seus próprios
equipamentos, ícones, enlaces, métricas e posições. O tipo **Mapa** começa vazio
e usa React Flow para montar a topologia:
arraste os hosts, gráficos e câmeras para posicionar, conecte os equipamentos
pelas alças para criar enlaces direcionais animados e navegue com zoom, controles
e minimapa. As conexões e posições são salvas por painel. Os nós de host mostram
ícones configuráveis de link, switch, roteador, VM ou computador e o estado de
disponibilidade; gráficos podem combinar
até oito séries da mesma unidade e oferecem períodos de 15 minutos a 30 dias,
escala vertical automática e rótulos de horário. Ative **Editar painel** para
mover blocos e criar ou remover conexões.
Em qualquer painel, também é possível criar seções do tipo **Mapa de topologia**;
cada seção tem seu próprio canvas, equipamentos e conexões, sem misturar enlaces
com outros mapas do mesmo painel.
Para exibir o tráfego de um enlace, selecione a conexão no modo de edição e
configure um item numérico de interface do Zabbix (taxas em bits/s ou bytes/s,
ou um contador de bytes). O mapa consulta o histórico recente e apresenta o
tráfego convertido para Mbps; contadores são calculados pela variação entre as
coletas. A leitura é atualizada conforme o intervalo de atualização do painel.

Na biblioteca de painéis (`#/dashboards`), o botão **Novo painel** está
disponível para todos os grupos. O diálogo de criação permite escolher a
visibilidade inicial (público ou privado); para visualizadores a criação é
sempre privada. A biblioteca exibe o selo **Público** ou **Privado · Seu
painel** em cada cartão, e contas sem nenhum painel visível veem um estado
vazio com o botão **Criar painel**.

## Backup e migração de painéis

Na página **Painéis**, o administrador pode baixar **Exportar painéis**: um
arquivo JSON (nome `ntibix-paineis-AAAA-MM-DD.json`) com todos os painéis,
seções, indicadores, mapas, preferências e regras de alerta. No novo ambiente,
**Importar painéis** aceita esse arquivo em dois modos:

- **Mesclar com os atuais** — atualiza os painéis com o mesmo identificador,
  adiciona os novos e mantém os demais;
- **Substituir tudo** — aplica o arquivo exatamente como foi exportado.

A importação passa pela mesma validação de salvamento da interface (painéis,
seções, indicadores e conexões) e, se um painel do arquivo for inválido, nada
é gravado. As contas de usuário não fazem parte do arquivo: no novo ambiente,
crie o administrador com `npm run create-admin` antes de importar. A API expõe
as ações em `GET /api/backup/export` e `POST /api/backup/import`, liberadas
somente para administradores com sessão ativa.

A configuração dos painéis, as contas e as sessões ficam no banco próprio
`monitoring_nti`, separado do banco de métricas do Zabbix. Senhas continuam
armazenadas somente como hashes scrypt; tokens de sessão são armazenados como
hashes SHA-256. Os JSONs antigos servem apenas como fonte de importação inicial
e devem ser mantidos fora do Git e protegidos até o fim da migração.
