# MenuFlixx — cardápio em vídeo para bares e restaurantes

Plataforma própria, fora do Muse, no modelo SaaS tipo Kiwify: cada
restaurante cria o seu login, edita só o seu cardápio e recebe os pedidos
no seu painel. O dono da plataforma (Nicolas) vê todos os restaurantes.

> **Não é a versão do Muse.** A versão do Muse era só demonstração
> (Bar do Rubinho, um restaurante). Esta aqui é código de verdade, que
> você pode colocar no ar e vender para vários restaurantes.

## O que tem

- **Multi-tenant:** cada restaurante tem dono (e-mail + senha com hash
  bcrypt), PIN da equipe (também com hash) e dados isolados por
  `restaurant_id` em todas as consultas. Um restaurante nunca vê os
  dados do outro (testado em `npm test`).
- **Cliente:** cardápio público por restaurante/mesa
  (`/cardapio.html?r=bar-do-rubinho&mesa=01`) — feed vertical em tela
  cheia, arrasta para cima para o próximo prato, foto e vídeo juntos,
  nome/descrição/preço, adicionar ao pedido, chamar garçom e pedir a conta.
- **Painel da equipe:** `/painel.html?r=bar-do-rubinho` — entra com o PIN,
  vê só os pedidos/chamados/contas daquele restaurante, atualiza a cada
  4 segundos, marca como atendido.
- **Painel do dono do restaurante:** `/dashboard.html` — cria o
  restaurante, adiciona/edita/exclui pratos (nome, descrição, preço,
  foto, vídeo), vê os links do cliente e do painel. Tem **editor
  visual estilo Shopify** por restaurante (logo, cor de fundo, cor de
  destaque, cor do texto, cor principal e fonte, com prévia ao vivo)
  e **upload de foto direto da galeria/pasta do celular** para a logo
  e para cada prato — URL de imagem continua aceita como opção.
- **Administrador da plataforma:** `/admin.html` — lista todos os
  restaurantes, dono, pratos e pedidos. O login admin é o e-mail
  definido em `ADMIN_EMAIL` (ver abaixo).
- **Banco:** SQLite (`menuflixx.db`, criado sozinho), sem build step.
  Em produção no Railway ele vive no volume persistente em `/data`
  (ver "Banco em produção" abaixo) — sem o volume, o arquivo some a
  cada redeploy.

## Rodar localmente

Pré-requisito: Node.js 22 ou mais novo.

```bash
cd menuflixx
npm install
npm run seed    # cria o Bar do Rubinho de demonstração (4 pratos)
npm start       # abre em http://localhost:3000
```

O `npm run seed` cria o dono demo e imprime a senha e o PIN **uma
única vez** no terminal. Não há senha padrão no código. Para escolher
as credenciais, rode assim:

```bash
DEMO_EMAIL=voce@menuflixx.com.br DEMO_PASSWORD='uma-senha-forte' DEMO_STAFF_PIN=482916 npm run seed
```

Para o administrador da plataforma (Nicolas), defina antes de criar
a conta:

```bash
ADMIN_EMAIL=nicolasygor34@gmail.com
```

Só o **primeiro** usuário da base vira `admin` (se o e-mail bater com
`ADMIN_EMAIL`) e vê `/admin.html`. Cadastrar esse e-mail depois, com a
base já tendo usuários, cria uma conta comum — não vira admin.

## Testar no navegador (fluxo completo)

1. Abra http://localhost:3000
2. **Cliente:** clique em "Ver cardápio do cliente" → arraste para cima
   entre os pratos → Adicionar → "Ver pedido" → pedido enviado.
3. **Equipe:** abra http://localhost:3000/painel.html?r=bar-do-rubinho
   em outra aba → digite o PIN do seed → o pedido aparece em até 4 s →
   "Marcar como atendido".
4. **Dono do restaurante:** "Entrar / Criar conta" → crie um restaurante
   novo → adicione pratos → o cardápio dele é
   `/cardapio.html?r=<slug-do-restaurante>`.
5. **Admin:** entre com o e-mail de `ADMIN_EMAIL` → `/admin.html`.

## Testar pela API (curl)

```bash
# 1. criar conta do dono
curl -s -X POST localhost:3000/api/auth/signup -H 'Content-Type: application/json' \
  -d '{"email":"dono@teste.local","password":"senha-forte-123"}'
# guarde o token e use como: -H "Authorization: Bearer TOKEN"
# 2. criar restaurante (PIN da equipe)
curl -s -X POST localhost:3000/api/restaurants -H "Authorization: Bearer TOKEN" \
  -H 'Content-Type: application/json' \
  -d '{"name":"Bar do Rubinho","slug":"bar-do-rubinho","staff_pin":"482916"}'
# 3. cardápio público
curl -s localhost:3000/api/public/r/bar-do-rubinho
# 4. pedido do cliente (use o id do prato)
curl -s -X POST localhost:3000/api/public/r/bar-do-rubinho/orders \
  -H 'Content-Type: application/json' \
  -d '{"table_label":"Mesa 01","items":[{"dish_id":1,"qty":1}]}'
# 5. painel da equipe (PIN)
curl -s -X POST localhost:3000/api/public/r/bar-do-rubinho/staff-login \
  -H 'Content-Type: application/json' -d '{"pin":"482916"}'
```

Ou rode o teste automático (não precisa de navegador):

```bash
npm test
```

Ele faz signup → restaurante → prato → pedido → painel → atendido →
e prova o isolamento entre restaurantes.

## Colocar no ar (de graça, para começar)

1. **Código:** suba esta pasta para um repositório no GitHub.
2. **Hospedagem:** crie um serviço no [Railway](https://railway.app)
   ou no [Render](https://render.com) apontando para o repositório,
   comando de início `npm start`. Os dois têm plano gratuito para começar.
   Defina as variáveis de ambiente: `SESSION_SECRET` (uma frase longa
   e aleatória), `ADMIN_EMAIL` (seu e-mail) e `PORT` (a plataforma define).
   **Notificação push (pedido novo, mesmo com o painel fechado):**
   rode `node scripts/gen-vapid.js` e defina no Railway
   `VAPID_PUBLIC_KEY` e `VAPID_PRIVATE_KEY` (e, se quiser,
   `VAPID_SUBJECT`, ex.: `mailto:nicolasygor34@gmail.com`). A privada
   nunca vai para o código nem para o GitHub — só para as Variables do
   Railway. Sem essas duas variáveis, o push fica desativado e o botão
   "Ativar notificações" do painel avisa isso; nada quebra. Depois de
   definir, cada aparelho da equipe toca em "Ativar notificações" no
   painel (com o app instalado na tela inicial, no Android funciona com
   o app fechado; no iPhone precisa de iOS 16.4+). Ao entrar um pedido
   novo, o servidor envia o push e o toque na notificação abre o painel.
3. **Banco em produção — VOLUME PERSISTENTE (obrigatório, senão o banco some):**
   Por padrão o Railway usa armazenamento efêmero: a cada redeploy ele
   cria um container novo e o arquivo `menuflixx.db` some junto com
   contas, restaurantes, pratos e pedidos. Para não perder mais nada:
   - **O volume NÃO é criado por código nem por `railway.json`** — a
     documentação oficial do Railway só prevê criá-lo pelo painel
     (ou pela CLI). O `railway.json` deste repo só define build e
     healthcheck; ele não anexa volume nenhum.
   - **No painel do Railway:** abra o projeto → clique no serviço
     do MenuFlixx → pressione `⌘K` (ou botão direito no canvas) →
     **Add Volume** → selecione o serviço → **Mount Path: `/data`** →
     Add. (Também dá pela CLI: `railway volume add` e depois ligar
     o volume ao serviço.)
   - **Variável de ambiente: nenhuma ação obrigatória.** Ao anexar o
     volume, o Railway injeta sozinho `RAILWAY_VOLUME_MOUNT_PATH=/data`
     e o servidor passa a usar `/data/menuflixx.db` automaticamente.
     Se preferir ser explícito, defina também `DB_PATH=/data/menuflixx.db`
     nas Variables do serviço.
   - **Redeploy:** anexar o volume já dispara um redeploy. O servidor
     cria o diretório e as tabelas sozinho no primeiro boot no volume.
   - **Atenção — migração única:** o volume começa **vazio**. Os dados
     que estavam no container antigo não migram sozinhos. Depois de
     anexar o volume, recrie a conta e os restaurantes **uma última
     vez** (via `/auth.html` ou pelo script de recriação) e depois
     nunca mais — os próximos redeploys mantêm tudo.
   - **Como confirmar que funcionou:** depois do deploy com volume,
     crie um prato de teste, faça um novo deploy (qualquer push) e veja
     se o prato continua lá. Se sumir, o volume não está montado: confira
     em Settings → Volumes e veja no log do deploy a linha
     `Banco SQLite: /data/menuflixx.db`. Se o log mostrar
     `menuflixx.db` sem `/data`, o volume não foi anexado.
   - Alternativa (só se o volume for inviável): Postgres gerenciado do
     Railway. Exigiria trocar `node:sqlite` por um driver `pg` e usar
     `DATABASE_URL` — não está implementado, e tem custo de banco
     gerenciado. O volume é mais simples, mais barato e mantém o
     SQLite atual.
4. **Domínio:** compre `menuflixx.com.br` (ou outro) e aponte para a
   hospedagem. O link do cliente fica
   `https://menuflixx.com.br/cardapio.html?r=bar-do-rubinho&mesa=01`
   — dá para gerar um QR Code por mesa com esse link.
5. **Primeiro restaurante real:** ele cria a conta em
   `/auth.html`, cria o restaurante, cadastra pratos com foto/vídeo
   e usa o PIN no painel. Você não precisa cadastrar nada por ele.

## O que ainda falta para vender de verdade

- **Não está publicado:** não há URL pública ainda — é preciso fazer o
  passo "Colocar no ar" acima e comprar o domínio.
- **Pagamento/mensalidade:** ainda não há cobrança (Pix/cartão) nem
  bloqueio de restaurante inadimplente — hoje qualquer conta criada
  funciona. É o próximo passo (Stripe/Mercado Pago).
- **Upload de vídeo:** foto já sobe direto pelo painel (galeria do
  celular, reduzida no aparelho, máx. 5 MB, JPEG/PNG/WebP/GIF,
  validada pelos bytes no servidor e salva em `uploads/` junto do
  banco — `/data/uploads` no volume do Railway). Vídeo continua por
  URL.
- **Notificação em tempo real:** o painel atualiza por polling a cada
  4 s (funciona, mas não apita). Som/vibração e WebSocket ficam para
  depois.

## Segurança e privacidade

- Senhas (dono e cliente) e PIN da equipe só com hash bcrypt; token de
  sessão assinado e com expiração (dono 7 dias, equipe/cliente 30 dias).
- Limite de tentativas: 10 falhas de login/PIN em 15 min por IP+alvo
  bloqueiam temporariamente (429). Cadastro e pedido público também têm
  teto anti-spam. Os contadores ficam na memória do processo.
- PIN da equipe novo precisa ser forte: 6 a 12 dígitos, sem sequência
  óbvia (123456) nem repetição (111111, 121212). PIN antigo continua
  valendo até o dono trocar no painel — troque PINs fracos (ex.: 1234).
- Cliente apaga a própria conta em "Meus pedidos" → "Apagar minha
  conta" (com senha): conta e favoritos somem, pedidos antigos são
  anonimizados e o relatório do dono continua certo.
- Página pública de privacidade em `/privacidade.html`, linkada no
  cardápio, no cadastro e nas páginas da plataforma.
- Cabeçalhos de segurança (CSP, X-Frame-Options, Referrer-Policy,
  nosniff, HSTS em HTTPS) em todas as respostas.
