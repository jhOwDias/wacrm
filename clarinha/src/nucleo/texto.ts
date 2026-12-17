import { createHmac } from 'node:crypto';

export function apenasDigitos(s: string): string {
  return s.replace(/\D+/g, '');
}

/** Normaliza nome: sem acentos, minúsculo, espaços simples. Não faz correspondência aproximada. */
export function normalizarNome(s: string): string {
  return s
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/[^a-z\s'-]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

export function cpfValido(cpf: string): boolean {
  const d = apenasDigitos(cpf);
  if (d.length !== 11 || /^(\d)\1{10}$/.test(d)) return false;
  const calc = (n: number) => {
    let soma = 0;
    for (let i = 0; i < n; i++) soma += Number(d[i]) * (n + 1 - i);
    const r = (soma * 10) % 11;
    return r === 10 ? 0 : r;
  };
  return calc(9) === Number(d[9]) && calc(10) === Number(d[10]);
}

export function hashCpf(cpf: string, pimenta: string): string {
  return createHmac('sha256', pimenta).update(apenasDigitos(cpf)).digest('hex');
}

/** Número CNJ: 20 dígitos (NNNNNNN-DD.AAAA.J.TR.OOOO). Zeros à esquerda preservados. */
export function numeroCnj(s: string): string | null {
  const d = apenasDigitos(s);
  return d.length === 20 ? d : null;
}

export function formatarCnj(d: string): string {
  if (d.length !== 20) return d;
  return `${d.slice(0, 7)}-${d.slice(7, 9)}.${d.slice(9, 13)}.${d.slice(13, 14)}.${d.slice(14, 16)}.${d.slice(16)}`;
}

/** Telefone brasileiro para E.164. Aceita com/sem 55, com/sem 9º dígito como veio. */
export function telefoneE164(s: string): string | null {
  let d = apenasDigitos(s);
  if (d.startsWith('00')) d = d.slice(2);
  if (d.length === 10 || d.length === 11) d = '55' + d;
  if (!/^55\d{10,11}$/.test(d)) return null;
  return '+' + d;
}

/** Compara telefones tolerando a presença/ausência do 9º dígito de celular brasileiro. */
export function mesmoTelefone(a: string, b: string): boolean {
  const na = telefoneE164(a);
  const nb = telefoneE164(b);
  if (!na || !nb) return false;
  if (na === nb) return true;
  const sem9 = (t: string) => (t.length === 14 && t[5] === '9' ? t.slice(0, 5) + t.slice(6) : t);
  return sem9(na) === sem9(nb);
}

/** (67) 99132-7557 a partir de +556791327557 ou +5567991327557. */
export function telefoneExibicao(e164: string): string {
  const d = apenasDigitos(e164).replace(/^55/, '');
  const ddd = d.slice(0, 2);
  let n = d.slice(2);
  if (n.length === 8 && /^[6-9]/.test(n)) n = '9' + n; // celular sem o 9º dígito
  return n.length === 9 ? `(${ddd}) ${n.slice(0, 5)}-${n.slice(5)}` : `(${ddd}) ${n.slice(0, 4)}-${n.slice(4)}`;
}

export function mascararTelefone(e164: string): string {
  const d = apenasDigitos(e164);
  return `+${d.slice(0, 4)}*****${d.slice(-4)}`;
}

export function contarEmojis(s: string): number {
  return (s.match(/\p{Extended_Pictographic}/gu) || []).length;
}
