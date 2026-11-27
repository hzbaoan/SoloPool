import { useEffect, useMemo, useState, type ReactNode } from 'react';
import { createRoot } from 'react-dom/client';
import { clientPath, isBitcoinAddress, type ChartPoint, type ClientInfo, type DashboardConfig, type FoundBlock, type NetworkInfo, type SiteInfo, type WorkerGroupInfo, type WorkerInfo } from '@solo-pool/shared';
import { ago, appPath, estimatedBlockTime, groups, hashRate, numberSuffix, readRoute, twoHourAverage } from './format';
import './styles.css';
import './chart.css';

let nextScoreId = 0;
type Resource<T> = { revision: number; url: string | null; data?: T; error?: string; loading: boolean };
type ResourceResult<T> = Resource<T> & { refresh: () => void };
function useResource<T>(url: string | null): ResourceResult<T> {
  const [state, setState] = useState<Resource<T>>({ revision: 0, url, loading: !!url });
  const [revision, refresh] = useState(0);
  useEffect(() => {
    if (!url) return;
    const targetUrl = url;
    let disposed = false; let controller: AbortController | undefined;
    async function load() {
      controller?.abort(); controller = new AbortController();
      try {
        const response = await fetch(targetUrl, { signal: controller.signal, credentials: 'same-origin', headers: { Accept: 'application/json' } });
        if (!response.ok) throw new Error(response.status === 404 ? 'Worker session not found' : `API unavailable (${response.status})`);
        const data = await response.json() as T;
        if (!disposed) setState({ revision, url: targetUrl, data, loading: false });
      } catch (error) {
        if (!disposed && !(error instanceof DOMException && error.name === 'AbortError')) setState({ revision, url: targetUrl, error: error instanceof Error ? error.message : 'Request failed', loading: false });
      }
    }
    void load(); const timer = setInterval(() => { if (!document.hidden) void load(); }, 30000);
    return () => { disposed = true; controller?.abort(); clearInterval(timer); };
  }, [url, revision]);
  const visibleState: Resource<T> = state.url === url ? state : { revision, url, loading: !!url };
  return { ...visibleState, refresh: () => refresh(v => v + 1) };
}
function Link({ href, children }: { href: string; children: ReactNode }) {
  return <a href={href} onClick={event => {
    if (!event.ctrlKey && !event.metaKey && !event.shiftKey && event.button === 0) { event.preventDefault(); history.pushState(null, '', href); dispatchEvent(new PopStateEvent('popstate')); }
  }}>{children}</a>;
}
function Chart({ points, log = false, showAverage = false, difficulty = 0 }: { points: ChartPoint[]; log?: boolean; showAverage?: boolean; difficulty?: number }) {
  const data = points.filter(p => Number.isFinite(Number(p.data)) && Number.isFinite(Date.parse(p.label))).map(p => ({ x: Date.parse(p.label), y: Number(p.data) }));
  if (!data.length) return <p className="empty">No hashrate samples yet</p>;
  const averages = showAverage ? twoHourAverage(points).filter(p => Number.isFinite(Number(p.data)) && Number.isFinite(Date.parse(p.label))).map(p => ({ x: Date.parse(p.label), y: Number(p.data) })) : [];
  const all = [...data, ...averages];
  const minX = data[0].x, maxX = Math.max(minX + 1, data[data.length - 1].x);
  const rawMin = Math.min(...all.map(p => p.y)), rawMax = Math.max(...all.map(p => p.y));
  const minY = log ? Math.log10(Math.max(rawMin, 1)) : 0, maxY = Math.max(minY + 1, log ? Math.log10(Math.max(rawMax, 1)) : rawMax);
  const coordinates = (series: typeof data) => series.map(p => ({ ...p,
    cx: 58 + (p.x - minX) / (maxX - minX) * 680,
    cy: 180 - ((log ? Math.log10(Math.max(p.y, 1)) : p.y) - minY) / (maxY - minY) * 145,
  }));
  const pointsPath = (series: typeof data) => {
    const plotted = coordinates(series);
    if (!plotted.length) return '';
    if (plotted.length < 3) return plotted.map((p, i) => `${i ? 'L' : 'M'}${p.cx},${p.cy}`).join(' ');
    return plotted.slice(1).map((point, index) => {
      const start = plotted[index];
      const previous = plotted[Math.max(0, index - 1)];
      const next = plotted[index + 2] ?? point;
      const control1X = start.cx + (point.cx - previous.cx) / 6;
      const control1Y = start.cy + (point.cy - previous.cy) / 6;
      const control2X = point.cx - (next.cx - start.cx) / 6;
      const control2Y = point.cy - (next.cy - start.cy) / 6;
      const prefix = index === 0 ? `M${start.cx},${start.cy} ` : '';
      return `${prefix}C${control1X},${control1Y} ${control2X},${control2Y} ${point.cx},${point.cy}`;
    }).join(' ');
  };
  const peak = Math.max(...data.map(p => p.y));
  const pointTitle = (value: number, timestamp: number) => `${hashRate(value)} · ${estimatedBlockTime(value, difficulty)} · ${new Date(timestamp).toLocaleString()}`;
  return <div className="chart"><svg role="img" aria-label="Hashrate over time" viewBox="0 0 800 250">
    <title>Hashrate over time. Hover over a sample to see its estimated time to find a block.</title>
    <desc>Ten minute hashrate samples{showAverage ? ' and two hour averages' : ''} with estimated block times.</desc>
    <line x1="58" y1="180" x2="738" y2="180"/><line x1="58" y1="30" x2="58" y2="180"/>
    <text x="4" y="38">{hashRate(rawMax)}</text><text x="4" y="176">{hashRate(rawMin)}</text>
    <path data-series="ten-minute" d={pointsPath(data)}/>
    {coordinates(data).map(p => <circle key={`point-${p.x}-${p.y}`} className="chart-point" cx={p.cx} cy={p.cy} r="2.5"><title>{pointTitle(p.y, p.x)}</title></circle>)}
    {showAverage && averages.length > 0 && <><path className="chart-average" data-series="two-hour-average" d={pointsPath(averages)}/>
      {coordinates(averages).map(p => <circle key={`average-${p.x}-${p.y}`} className="chart-average-point" cx={p.cx} cy={p.cy} r="3"><title>2 hour average · {pointTitle(p.y, p.x)}</title></circle>)}</>}
    <text x="58" y="207">{new Date(minX).toLocaleString()}</text><text x="738" y="207" textAnchor="end">{new Date(maxX).toLocaleString()}</text>
    <text x="58" y="232">Peak {hashRate(peak)} · {estimatedBlockTime(peak, difficulty)}</text>
  </svg><div className="chart-legend"><span><i className="legend-ten-minute"/>10 Minute</span>{showAverage && <span><i className="legend-average"/>2 Hour</span>}</div></div>;
}
function Blocks({ blocks }: { blocks: FoundBlock[] }) {
  const [page, setPage] = useState(0), [size, setSize] = useState(10);
  const pages = Math.max(1, Math.ceil(blocks.length / size)), current = Math.min(page, pages - 1);
  return <section className="card"><h2>Found Blocks</h2><div className="scroll"><table><thead><tr><th>Height</th><th>Address</th><th>Worker</th><th>Session</th><th>Status</th><th>Confirmations</th></tr></thead><tbody>{blocks.slice(current * size, (current + 1) * size).map((b, i) => <tr key={b.hash ?? `${b.height}-${i}`}><td>{b.height}</td><td className="mono"><Link href={appPath(b.minerAddress)}>{b.minerAddress}</Link></td><td>{b.worker}</td><td>{b.sessionId}</td><td>{b.status || 'accepted'}</td><td>{b.confirmations || 0}</td></tr>)}</tbody></table></div>{!blocks.length && <p className="empty">No blocks found yet</p>}{blocks.length > size && <div className="pagination"><button type="button" disabled={!current} onClick={() => setPage(current - 1)}>Previous</button><span>{current * size + 1}–{Math.min((current + 1) * size, blocks.length)} of {blocks.length}</span><button type="button" disabled={current >= pages - 1} onClick={() => setPage(current + 1)}>Next</button></div>}<label className="page-size">Rows <select aria-label="Rows per page" value={size} onChange={e => { setSize(Number(e.target.value)); setPage(0); }}>{[10, 25, 50].map(n => <option key={n}>{n}</option>)}</select></label></section>;
}
function WorkerTable({ info, address }: { info: ClientInfo; address: string }) {
  const [collapsed, setCollapsed] = useState<Set<string>>(new Set());
  const grouped = useMemo(() => groups(info.workers), [info.workers]);
  return <section className="card"><h2>Workers <small>{info.workersCount} sessions</small></h2><div className="scroll"><table><thead><tr><th>Name</th><th>Session ID</th><th>Hash Rate</th><th>Best Difficulty</th><th>Uptime</th><th>Last Seen</th></tr></thead><tbody>{[...grouped].map(([name, group]) => <WorkerRows key={name} {...{ name, group, address, collapsed }} toggle={() => setCollapsed(old => { const next = new Set(old); if (next.has(name)) next.delete(name); else next.add(name); return next; })}/>)}</tbody></table></div>{!info.workers.length && <p className="empty">No workers connected</p>}</section>;
}
function WorkerRows({ name, group, address, collapsed, toggle }: { name: string; group: ReturnType<typeof groups> extends Map<string, infer G> ? G : never; address: string; collapsed: Set<string>; toggle: () => void }) {
  return <><tr className="group"><td><button type="button" className="toggle" aria-label={`Toggle ${name}`} aria-expanded={!collapsed.has(name)} onClick={toggle}>{collapsed.has(name) ? '+' : '−'}</button> <Link href={appPath(address, name)}>{name}</Link></td><td>{group.sessionCount} Sessions</td><td>{hashRate(group.totalHashRate)}</td><td>{numberSuffix(group.bestDifficulty)}</td><td/><td/></tr>{!collapsed.has(name) && group.workers.map(worker => <tr key={worker.sessionId}><td/><td><Link href={appPath(address, name, worker.sessionId)}>{worker.sessionId}</Link></td><td>{hashRate(worker.hashRate)}</td><td>{numberSuffix(Number(worker.bestDifficulty))}</td><td>{ago(worker.startTime)}</td><td>{ago(worker.lastSeen)}</td></tr>)}</>;
}
function App() {
  const [location, setLocation] = useState(window.location.pathname), [addressInput, setAddress] = useState('');
  useEffect(() => { const change = () => setLocation(window.location.pathname); addEventListener('popstate', change); return () => removeEventListener('popstate', change); }, []);
  const route = readRoute(location), [address, worker, session] = route.segments;
  const config = useResource<DashboardConfig>('/api/config');
  const info = useResource<SiteInfo>(route.kind === 'home' ? '/api/info' : null);
  const scores = info.data?.highScores;
  const rankedScores = useMemo(() => (scores ?? []).map(score => ({ score, key: ++nextScoreId })), [scores]);
  const network = useResource<NetworkInfo>(route.kind !== 'invalid' ? '/api/network' : null);
  const client = useResource<ClientInfo>(route.kind === 'address' ? clientPath(address) : null);
  const chart = useResource<ChartPoint[]>(route.kind === 'home' ? '/api/info/chart' : route.kind === 'address' ? clientPath(address, 'chart') : null);
  const workerInfo = useResource<WorkerGroupInfo & Partial<WorkerInfo>>(route.kind === 'group' ? clientPath(address, worker) : route.kind === 'session' ? clientPath(address, worker, session) : null);
  const error = config.error || info.error || network.error || client.error || chart.error || workerInfo.error;
  const valid = !!config.data && isBitcoinAddress(addressInput, config.data.network);
  const refresh = () => { for (const resource of [config, info, network, client, chart, workerInfo]) resource.refresh(); };
  return <><header><Link href="/"><img src="/assets/brand/solo-pool.svg" alt="Solo Pool logo"/>Solo Pool</Link><nav><Link href="/">Pool</Link>{address && <Link href={appPath(address)}>Dashboard</Link>}<button type="button" onClick={refresh}>Refresh</button></nav></header><main>
    {error && <div role="alert" className="error">{error}. <button type="button" onClick={refresh}>Retry</button></div>}
    {route.kind === 'invalid' ? <section className="card"><h1>Page not found</h1><Link href="/">Return to pool</Link></section> : route.kind === 'home' ? <>
      <section className="card hero"><img src="/assets/brand/solo-pool.svg" alt=""/><h1>Solo Pool</h1><p>Self-Hosted Solo Bitcoin Mining Pool</p><p>Block rewards are paid directly to the winning miner.</p>{config.data?.stratumPublicUrl?.trim() && <div data-testid="stratum-connection">Stratum connection <code>{config.data.stratumPublicUrl.trim()}</code></div>}</section>
      <section className="card"><h2>Login</h2><form onSubmit={event => { event.preventDefault(); if (valid) { history.pushState(null, '', appPath(addressInput)); dispatchEvent(new PopStateEvent('popstate')); } }}><label htmlFor="address">Bitcoin address</label><input id="address" placeholder="Address (bc1...)" value={addressInput} maxLength={128} onChange={e => setAddress(e.target.value)}/><button type="submit" disabled={!valid}>My Workers</button></form></section>
      <section className="card"><h2>Pool Hashrate</h2><p>Uptime: {ago(info.data?.uptime)}</p>{chart.data ? <Chart points={chart.data} log difficulty={network.data?.difficulty}/> : <p role="status">Loading chart…</p>}</section>
      <section className="card"><h2>Online Devices</h2><div className="scroll"><table><thead><tr><th>Device</th><th>Currently Working</th><th>Total Hash Rate</th><th>Best Difficulty</th></tr></thead><tbody>{info.data?.userAgents.map(u => <tr key={JSON.stringify(u.userAgent)}><td>{u.userAgent || 'unknown'}</td><td>{u.count}</td><td>{hashRate(u.totalHashRate)}</td><td>{numberSuffix(u.bestDifficulty)}</td></tr>)}</tbody></table></div></section>
      <section className="card"><h2>High Scores</h2><div className="scroll"><table><thead><tr><th>Rank</th><th>Difficulty</th><th>Device</th><th>When</th></tr></thead><tbody>{rankedScores.map(({ score, key }, i) => <tr key={key}><td>#{i + 1}</td><td>{numberSuffix(score.bestDifficulty)}</td><td>{score.bestDifficultyUserAgent || 'unknown'}</td><td>{ago(score.updatedAt)} ago</td></tr>)}</tbody></table></div></section>
      <Blocks blocks={info.data?.blockData ?? []}/>
    </> : <><div className="breadcrumbs"><Link href="/">Pool</Link> / <Link href={appPath(address)}>{address}</Link>{worker && <> / <Link href={appPath(address, worker)}>{worker}</Link></>}{session && <> / {session}</>}</div>
      <div className="metrics">{[['Your Best Difficulty', numberSuffix(client.data?.bestDifficulty ?? workerInfo.data?.bestDifficulty ?? 0)], ['Network Difficulty', numberSuffix(network.data?.difficulty)], ['Network Hash Rate', hashRate(network.data?.networkhashps)], ['Block Height', String(network.data?.blocks ?? '…')]].map(([label, value]) => <section className="card" key={label}><h2>{label}</h2><strong>{value}</strong></section>)}</div>
      {route.kind === 'address' ? client.data ? <WorkerTable info={client.data} address={address}/> : !client.error && <p role="status">Loading workers…</p> : <section className="card"><h1>{workerInfo.data?.name ?? worker}</h1>{session && <p>Session: {session}</p>}{workerInfo.data?.startTime && <p>Uptime: {ago(workerInfo.data.startTime)}</p>}</section>}
      <section className="card"><h2>Hashrate</h2>{(chart.data || workerInfo.data?.chartData) ? <Chart points={chart.data ?? workerInfo.data?.chartData ?? []} showAverage={route.kind === 'address'} difficulty={network.data?.difficulty}/> : !error && <p role="status">Loading chart…</p>}</section>
    </>}
    <footer>Solo mining · Direct block rewards · <span>{config.data?.network ?? 'Connecting'}</span></footer>
  </main></>;
}
const container = document.getElementById('root');
if (!container) throw new Error('Missing dashboard root');
createRoot(container).render(<App/>);
