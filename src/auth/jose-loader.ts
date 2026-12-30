type JoseModule = typeof import('jose');
const nativeImport = new Function('specifier', 'return import(specifier)') as (specifier: string) => Promise<JoseModule>;
export function loadJose() { return nativeImport('jose'); }
