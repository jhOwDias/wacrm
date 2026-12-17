/**
 * Assinador isolado. Roda num contêiner próprio, só na rede interna do Compose (sem porta publicada).
 * Recebe o webhook da Evolution API (que não assina nativamente), assina o corpo com HMAC usando a
 * chave de sessão rotativa publicada pela aplicação e repassa para /webhook/whatsapp.
 * Nenhum segredo fica gravado no cadastro do webhook do provedor.
 */
import http from 'node:http';
import { assinar, lerChavePublicada } from './integracoes/webhook.ts';

const DIR = process.env.CLARINHA_DIR_CHAVE_ASSINADOR || '/run/clarinha-assinador';
const DESTINO = process.env.ASSINADOR_DESTINO || 'http://app:3000/webhook/whatsapp';
const PORTA = Number(process.env.ASSINADOR_PORTA || 8081);
const LIMITE = 1_000_000;

http.createServer((req, res) => {
  if (req.method !== 'POST' || !req.url?.startsWith('/evolution')) { res.writeHead(404).end(); return; }
  const partes: Buffer[] = [];
  let tam = 0;
  req.on('data', (b: Buffer) => { tam += b.length; if (tam > LIMITE) req.destroy(); else partes.push(b); });
  req.on('end', async () => {
    try {
      const corpo = Buffer.concat(partes);
      const chave = await lerChavePublicada(DIR);
      const ts = String(Math.floor(Date.now() / 1000));
      const r = await fetch(DESTINO, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-clarinha-ts': ts, 'x-clarinha-assinatura': assinar(chave, ts, corpo) },
        body: corpo,
      });
      res.writeHead(r.status).end();
    } catch {
      res.writeHead(502).end();
    }
  });
}).listen(PORTA, '0.0.0.0', () => console.log(`[assinador] ouvindo na rede interna, porta ${PORTA}`));
