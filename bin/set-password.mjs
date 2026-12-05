#!/usr/bin/env node
/**
 * Make the sign-in password for your VERA server.
 *
 *   node bin/set-password.mjs
 *
 * Asks for a password (it is not shown as you type), and prints the two lines to
 * put in deploy/.env. Only a salted scrypt hash is stored — never the password.
 * Also prints a fresh session secret if you need one.
 */
import { randomBytes } from 'node:crypto';
import { hashPassword } from '../server/app.mjs';

async function ask(prompt) {
  process.stdout.write(prompt);
  const stdin = process.stdin;
  if (!stdin.isTTY) {
    const chunks = []; for await (const c of stdin) chunks.push(c);
    return Buffer.concat(chunks).toString('utf8').split('\n')[0];
  }
  stdin.setRawMode(true); stdin.resume(); stdin.setEncoding('utf8');
  return new Promise(resolve => {
    let s = '';
    stdin.on('data', ch => {
      if (ch === '\r' || ch === '\n') { stdin.setRawMode(false); stdin.pause(); process.stdout.write('\n'); resolve(s); }
      else if (ch === '\u0003') { process.stdout.write('\n'); process.exit(1); }
      else if (ch === '\u007f') s = s.slice(0, -1);
      else s += ch;
    });
  });
}

const pw = await ask('New VERA password: ');
if (pw.length < 12) { console.error('Use at least 12 characters — this guards paid AI keys on a public site.'); process.exit(1); }
if (process.stdin.isTTY) {
  const again = await ask('Again: ');
  if (again !== pw) { console.error('They did not match.'); process.exit(1); }
}
console.log('\nPut these in deploy/.env (replace any existing lines):\n');
console.log(`VERA_PASSWORD_HASH='${await hashPassword(pw)}'`);
console.log(`VERA_SESSION_SECRET=${randomBytes(32).toString('hex')}`);
console.log('\nChanging the session secret signs out every browser.');
