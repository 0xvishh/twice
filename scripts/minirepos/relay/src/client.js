export async function send(msg) {
  const token = process.env.RELAY_TOKEN;
  if (!token) throw new Error('RELAY_TOKEN is not set');
  const res = await fetch('http://127.0.0.1:7411/send', {
    method: 'POST',
    headers: { authorization: `Bearer ${token}` },
    body: JSON.stringify(msg),
  });
  if (!res.ok) throw new Error(`relay: HTTP ${res.status}`);
  return res.json();
}
export const encode = (m) => ({ ...m, v: 2 });
