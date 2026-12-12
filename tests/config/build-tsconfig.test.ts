import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { mkdirSync, rmSync, writeFileSync } from 'fs';
import path from 'path';
import ts from 'typescript';

/**
 * Build (`tsconfig.json`, `npm run build` → dist → Railway) test kodu derlememeli. `src/__tests__`
 * eskiden `src/**\/*` kapsamına girip dist'e, oradan prod imajına gidiyordu (backlog). Gerçek tsconfig
 * TypeScript'in kendi çözücüsüyle okunur: derlenecek dosya listesinde test dosyası olmamalı.
 * `src/` altında artık test yok; dışlamayı gerçekten sınamak için geçici tuzak dosyalar konur (aksi halde
 * `exclude` silinse de test yeşil kalırdı).
 */
const TUZAKLAR = [
  path.join('src', '__tests__', 'zz-build-tuzak.ts'),
  path.join('src', 'services', 'zz-build-tuzak.test.ts'),
  path.join('src', 'services', 'zz-build-tuzak.spec.ts'),
];
const KOK = path.resolve(__dirname, '../..');

function buildDosyalari(): string[] {
  const yol = ts.findConfigFile(KOK, ts.sys.fileExists, 'tsconfig.json');
  if (!yol) throw new Error('tsconfig.json bulunamadi');
  const { config, error } = ts.readConfigFile(yol, ts.sys.readFile);
  if (error) throw new Error(ts.flattenDiagnosticMessageText(error.messageText, '\n'));
  const parsed = ts.parseJsonConfigFileContent(config, ts.sys, path.dirname(yol));
  return parsed.fileNames.map((f) => path.relative(KOK, f));
}

describe('build tsconfig', () => {
  beforeAll(() => {
    for (const t of TUZAKLAR) {
      mkdirSync(path.join(KOK, path.dirname(t)), { recursive: true });
      writeFileSync(path.join(KOK, t), 'export {};\n');
    }
  });
  afterAll(() => {
    for (const t of TUZAKLAR) rmSync(path.join(KOK, t), { force: true });
    rmSync(path.join(KOK, 'src', '__tests__'), { recursive: true, force: true });
  });

  it('src altindaki uretim kodunu derler (kontrol)', () => {
    const dosyalar = buildDosyalari();
    expect(dosyalar).toContain(path.join('src', 'index.ts'));
    expect(dosyalar).toContain(path.join('src', 'services', 'quiz.service.ts'));
  });

  it('test dosyasi (__tests__, *.test.ts, *.spec.ts) derlemeye — yani dist\'e — girmez', () => {
    const dosyalar = buildDosyalari();
    const testler = dosyalar.filter((f) => /(^|\/)__tests__\/|\.(test|spec)\.ts$/.test(f));
    expect(testler).toEqual([]);
    // Tuzaklar diskte (kontrol): exclude olmasaydı listede olurlardı.
    expect(dosyalar).not.toContain(TUZAKLAR[0]);
  });
});
