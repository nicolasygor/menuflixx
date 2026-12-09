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
  foto, vídeo), vê os links do cliente e do painel.
- **Administrador da plataforma:** `/admin.html` — lista todos os
  restaurantes, dono, pratos e pedidos. O login admin é o e-mail
  definido em `ADMIN_EMAIL` (ver abaixo).
- **Banco:** SQLite (`menuflixx.db`, criado sozinho), sem build step.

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
DEMO_EMAIL=voce@menuflixx.com.br DEMO_PASSWORD='uma-senha-forte' DEMO_STAFF_PIN=1234 npm run seed
```

Para o administrador da plataforma (Nicolas), defina antes de criar
a conta:

```bash
ADMIN_EMAIL=nicolasygor34@gmail.com
```

Quem criar conta com esse e-mail vira `admin` e vê `/admin.html`.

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
  -d '{"name":"Bar do Rubinho","slug":"bar-do-rubinho","staff_pin":"1234"}'
# 3. cardápio público
curl -s localhost:3000/api/public/r/bar-do-rubinho
# 4. pedido do cliente (use o id do prato)
curl -s -X POST localhost:3000/api/public/r/bar-do-rubinho/orders \
  -H 'Content-Type: application/json' \
  -d '{"table_label":"Mesa 01","items":[{"dish_id":1,"qty":1}]}'
# 5. painel da equipe (PIN)
curl -s -X POST localhost:3000/api/public/r/bar-do-rubinho/staff-login \
  -H 'Content-Type: application/json' -d '{"pin":"1234"}'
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
3. **Banco em produção:** o SQLite grava em arquivo (`menuflixx.db`).
   Em hospedagem gratuita o arquivo pode ser apagado quando o serviço
   reinicia — para produção de verdade, troque o SQLite por um Postgres
   gerenciado (Railway/Render oferecem) e ajuste `server.js` para usar
   ele. A estrutura de tabelas é a mesma.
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
- **Upload de foto/vídeo:** hoje o prato usa URL de foto/vídeo
  (ex.: Unsplash ou link do vídeo). Upload direto pelo painel ainda
  não existe.
- **Notificação em tempo real:** o painel atualiza por polling a cada
  4 s (funciona, mas não apita). Som/vibração e WebSocket ficam para
  depois.
