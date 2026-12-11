// Gera as chaves VAPID da notificação push (Web Push).
// Uso: node scripts/gen-vapid.js
// Copie a saída para as variáveis de ambiente do Railway:
//   VAPID_PUBLIC_KEY, VAPID_PRIVATE_KEY
// (e, se quiser, VAPID_SUBJECT com um e-mail de contato).
// A PRIVADA nunca vai para o código, para o GitHub nem para o chat:
// só para as variáveis do Railway. Sem essas duas variáveis, o push
// fica desativado e o painel mostra isso no botão — nada quebra.
'use strict';
const webpush = require('web-push');
const keys = webpush.generateVAPIDKeys();
console.log('VAPID_PUBLIC_KEY=' + keys.publicKey);
console.log('VAPID_PRIVATE_KEY=' + keys.privateKey);
console.log('VAPID_SUBJECT=mailto:nicolasygor34@gmail.com');
