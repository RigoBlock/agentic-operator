export function createShieldSettingsNamespace(kv: KVNamespace, operatorAddress: string) {
  const navKey = `nav-shield-pct:${operatorAddress.toLowerCase()}`;
  const swapKey = `swap-shield-tolerance:${operatorAddress.toLowerCase()}`;
  const stub = {
    setNavThreshold: async (value: number) => { await kv.put(navKey, String(value), { expirationTtl: 600 }); },
    getNavThreshold: async () => {
      const value = await kv.get(navKey);
      return value === null ? null : Number(value);
    },
    clearNavThreshold: async () => { await kv.delete(navKey); },
    setSwapTolerance: async (value: number) => { await kv.put(swapKey, String(value), { expirationTtl: 600 }); },
    getSwapTolerance: async () => {
      const value = await kv.get(swapKey);
      return value === null ? null : Number(value);
    },
    clearSwapTolerance: async () => { await kv.delete(swapKey); },
  };
  return {
    idFromName: () => ({}),
    get: () => stub,
  };
}
