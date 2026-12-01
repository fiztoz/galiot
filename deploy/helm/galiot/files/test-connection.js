const base = process.env.GALIOT_TEST_URL;
const gate = process.env.GALIOT_GATE || null;
const expectRequired = process.env.EXPECT_TOKEN_REQUIRED === '1';
const headerName = 'x-galiot-access-token';
const health = async (headers) => {
  // A ready pod can still be temporarily unreachable through the Service.
  const attempts = 5;
  for (let attempt = 1; ; attempt++) {
    let response;
    try {
      response = await fetch(base + '/api/health', { headers, signal: AbortSignal.timeout(3000) });
    } catch (error) {
      if (attempt === attempts) throw error;
      console.warn(`Health request ${attempt}/${attempts} failed. Retrying.`, error.message);
      await Bun.sleep(1000 * 2 ** (attempt - 1));
      continue;
    }
    if (!response.ok) throw new Error('health HTTP ' + response.status);
    return response.json();
  }
};
const anon = await health({});
if (anon.ok !== true || anon.tokenRequired !== expectRequired) {
  throw new Error('unexpected health report: ' + JSON.stringify(anon));
}
if (expectRequired) {
  if (anon.tokenAccepted !== false) throw new Error('anonymous probe was accepted');
  const probe = 'probe-' + Math.random().toString(36).slice(2) + Date.now();
  const wrong = await health({ [headerName]: probe });
  if (wrong.tokenAccepted !== false) throw new Error('gate accepted a wrong probe');
  if (!gate) throw new Error('gate env missing from test pod — Secret wiring is wrong');
  const right = await health({ [headerName]: gate });
  if (right.tokenAccepted !== true) {
    throw new Error('gate rejected the configured value — Secret name/key wiring is wrong');
  }
  const api = await fetch(base + '/api/s3', { method: 'POST' });
  if (api.status !== 403) throw new Error('/api/s3 without gate returned ' + api.status + ', expected 403');
}
console.log('galiot health + gate checks passed');
