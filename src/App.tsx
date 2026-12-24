const FAMILIES = [
  { name: 'Kling', count: 4, models: 'kling-v4.5-preview (BeatAPI + PiAPI 480p), kling-v4, kling-v4-flash, kling-v3', file: 'worker/adapters/kling.ts' },
  { name: 'Seedance', count: 13, models: 'seedance-2.6, 2.6-flash, 2.5, 2.5-flash, 2, 2-fast, 2-mini + 6 beta', file: 'worker/adapters/seedance.ts' },
  { name: 'Veo', count: 1, models: 'veo-3.1 (fast / lite; quality retired 2026-12-12)', file: 'worker/adapters/veo.ts' },
  { name: 'MiniMax H3', count: 5, models: 'minimax-h3, fast, normal, max, max-turbo', file: 'worker/adapters/minimax.ts' },
  { name: 'Gemini Omni', count: 2, models: 'gemini-omni-1.2-flash, gemini-omni-1.1-flash', file: 'worker/adapters/gemini-omni.ts' },
  { name: 'Wan & HappyWan', count: 5, models: 'wan-3.0, wan-3.0-prime, happywan, happywan-prime, happywan-beta', file: 'worker/adapters/wan.ts' },
  { name: 'Others', count: 4, models: 'grok-imagine-video-1.5, pixverse-v7, magi-2, muse-video-2', file: 'worker/adapters/others.ts' },
];

export function App() {
  const total = FAMILIES.reduce((sum, f) => sum + f.count, 0);
  return (
    <main className="mx-auto max-w-4xl px-6 py-12 font-sans">
      <h1 className="font-display text-xl font-bold tracking-tight">BeatAPI Multi-Model Worker</h1>
      <p className="mt-1 text-sm text-[#5B6270] dark:text-[#8E95A2]">
        {total} live video models implemented &amp; verified against docs/beatapi/ (2026-12-24).
      </p>
      <div className="mt-6 overflow-hidden rounded-lg border border-[#E2E5EA] dark:border-[#232730]">
        <table className="w-full text-left text-xs">
          <thead className="border-b border-[#E2E5EA] bg-[#FAFAFB] text-[#5B6270] dark:border-[#232730] dark:bg-[#111318] dark:text-[#8E95A2]">
            <tr>
              <th className="px-4 py-2.5 font-medium">Family</th>
              <th className="px-4 py-2.5 font-medium">Count</th>
              <th className="px-4 py-2.5 font-medium">Models</th>
              <th className="px-4 py-2.5 font-medium text-right">Adapter</th>
            </tr>
          </thead>
          <tbody className="divide-y divide-[#E2E5EA] dark:divide-[#1E222B]">
            {FAMILIES.map((f) => (
              <tr key={f.name}>
                <td className="px-4 py-3 font-medium whitespace-nowrap">{f.name}</td>
                <td className="px-4 py-3 font-mono tabular-nums text-[#E5A93C]">{f.count}</td>
                <td className="px-4 py-3 text-[11px] text-[#5B6270] dark:text-[#8E95A2]">{f.models}</td>
                <td className="px-4 py-3 text-right font-mono text-[11px] text-[#5B6270] dark:text-[#8E95A2] whitespace-nowrap">{f.file}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </main>
  );
}

export default App;
