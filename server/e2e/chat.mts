// chat: sign in with a wallet signature, post, read back; a bad token is refused
import { generateKeyPairSigner, signBytes } from '@solana/kit';
const B = 'http://localhost:8790/api/arena';
const room = process.argv[2];
const post = async (p: string, b: any, h: any = {}) => { const r = await fetch(B + p, { method: 'POST', headers: { 'content-type': 'application/json', ...h }, body: JSON.stringify(b) }); return [r.status, await r.json()] as const; };
const k = await generateKeyPairSigner();
const [, m] = await post('/chat-auth/message', { wallet: k.address });
const sig = Buffer.from(await signBytes(k.keyPair.privateKey, new TextEncoder().encode(m.message))).toString('base64');
const [, v] = await post('/chat-auth/verify', { wallet: k.address, signature: sig });
console.log('token', !!v.token);
console.log('post', await post(`/chat/${room}`, { body: 'gl everyone' }, { 'x-arena-token': v.token }));
console.log('bad token', await post(`/chat/${room}`, { body: 'x' }, { 'x-arena-token': 'nope' }));
console.log('read', JSON.stringify((await (await fetch(`${B}/chat/${room}`)).json()).messages.map((x: any) => x.body)));
