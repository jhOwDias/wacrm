import net from 'node:net';

/**
 * Limitador de taxa de mensagens recebidas por telefone. Usa Redis (INCR + EXPIRE)
 * quando REDIS_URL existe; sem Redis, cai para memória local. Cliente RESP mínimo,
 * sem dependência externa.
 */
export class Limitador {
  private url: URL | null;
  private memoria = new Map<string, { n: number; ate: number }>();
  private limite: number;
  private janelaS: number;
  constructor(redisUrl: string | null, limite = 20, janelaS = 60) {
    this.url = redisUrl ? new URL(redisUrl) : null;
    this.limite = limite;
    this.janelaS = janelaS;
  }

  async permitir(chave: string): Promise<boolean> {
    if (this.url) {
      try {
        const n = await this.redis(['INCR', `clarinha:lim:${chave}`]);
        if (n === 1) await this.redis(['EXPIRE', `clarinha:lim:${chave}`, String(this.janelaS)]);
        return Number(n) <= this.limite;
      } catch {
        /* Redis fora: segue em memória */
      }
    }
    const agora = Date.now();
    const e = this.memoria.get(chave);
    if (!e || e.ate < agora) { this.memoria.set(chave, { n: 1, ate: agora + this.janelaS * 1000 }); return true; }
    e.n++;
    return e.n <= this.limite;
  }

  private redis(args: string[]): Promise<number | string> {
    const u = this.url!;
    return new Promise((resolve, reject) => {
      const s = net.connect(Number(u.port || 6379), u.hostname);
      s.setTimeout(1000, () => { s.destroy(); reject(new Error('timeout')); });
      let buf = '';
      const cmds: string[][] = [];
      if (u.password) cmds.push(['AUTH', decodeURIComponent(u.password)]);
      cmds.push(args);
      s.on('connect', () => {
        for (const c of cmds) s.write(`*${c.length}\r\n` + c.map((a) => `$${Buffer.byteLength(a)}\r\n${a}\r\n`).join(''));
      });
      s.on('data', (d) => {
        buf += d.toString();
        const linhas = buf.split('\r\n').filter(Boolean);
        if (linhas.length < cmds.length) return;
        const ult = linhas[cmds.length - 1];
        s.end();
        if (ult.startsWith('-')) reject(new Error('redis: erro'));
        else resolve(ult.startsWith(':') ? Number(ult.slice(1)) : ult.slice(1));
      });
      s.on('error', reject);
    });
  }
}
