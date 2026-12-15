import { createPrivateKey, createPublicKey, sign } from 'node:crypto';
import { readFile, writeFile } from 'node:fs/promises';
import { releaseKeys, signingBytes, verifyBlocks, verifyIndex } from '../core/plugin-trust.js';
import { readProfile, keyObjects } from './release-profile.mjs';
import { validId } from '../core/contract.js';

const [purpose, keyId, payloadFile, output, publicProfile] = process.argv.slice(2);
if (!['index','blocked'].includes(purpose) || !validId(keyId) || !output || process.stdin.isTTY) {
  throw new Error('用法：npm run sign:store -- <index 或 blocked> <keyId> <payload.json> <输出文件>，签名材料由标准输入管道传入');
}
const payload = JSON.parse(await readFile(payloadFile, 'utf8'));
const parts = [];
for await (const bytes of process.stdin) parts.push(bytes);
const privateKey = createPrivateKey(Buffer.concat(parts));
if (privateKey.asymmetricKeyType !== 'ed25519') throw new Error('要求 Ed25519 密钥');
const envelope = { version: 2, keyId, generatedAt: new Date().toISOString(), payload };
envelope.signature = sign(null, signingBytes(purpose, envelope), privateKey).toString('base64');
const verify = purpose === 'blocked' ? verifyBlocks : verifyIndex;
verify(envelope, publicProfile ? keyObjects(readProfile(publicProfile)) : [{ keyId, purpose, publicKey: createPublicKey(privateKey), from: '2000-01-01', until: '2100-01-01' }, ...releaseKeys]);
await writeFile(output, JSON.stringify(envelope, null, 2) + '\n', { flag: 'wx' });
console.log('已签名并自检', purpose, payload.sequence, keyId);
