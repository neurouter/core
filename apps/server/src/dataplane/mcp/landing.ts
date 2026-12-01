/**
 * The page a browser gets at an MCP URL (no sign-in): what the service is and how to add it to an AI agent.
 * One URL to share: agents use it as the MCP endpoint, people open it in a browser. Client steps follow each
 * client's own documentation; sign-in happens in the client's browser window when the agent connects.
 */

export interface LandingView {
  serverName: string;
  serverSlug: string;
  description: string;
  environmentName: string;
  production: boolean;
  organization: string;
  url: string;
  /** customers: anyone with an account at the API; members: the organization's Neurouter accounts */
  access: 'customers' | 'members';
  /** The API signs each user in itself (User sign-in / OAuth): who acts is the person, not a shared account. */
  perUser: boolean;
}

const esc = (v: string) => v.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]!);

const STYLE = `:root{--bg:#fafafa;--fg:#18181b;--muted:#71717a;--card:#fff;--line:#e4e4e7;--code:#f4f4f5;--accent:#18181b;--accent-fg:#fff}
@media(prefers-color-scheme:dark){:root{--bg:#09090b;--fg:#fafafa;--muted:#a1a1aa;--card:#18181b;--line:#27272a;--code:#27272a;--accent:#fafafa;--accent-fg:#18181b}}
*{box-sizing:border-box}body{font:15px/1.55 system-ui,-apple-system,sans-serif;margin:0;background:var(--bg);color:var(--fg)}
main{max-width:44rem;margin:0 auto;padding:2.5rem 1rem 3rem}h1{font-size:1.6rem;line-height:1.2;margin:0 0 .4rem}h2{font-size:1rem;margin:2rem 0 .6rem}
.muted{color:var(--muted)}.lead{font-size:1.05rem;margin:.25rem 0 0}.card{background:var(--card);border:1px solid var(--line);border-radius:.75rem;padding:1rem}
.url{display:flex;gap:.5rem;align-items:center;margin-top:.5rem}.url code{flex:1;min-width:0;overflow-x:auto;white-space:nowrap;padding:.55rem .7rem;border-radius:.5rem;background:var(--code);font-size:.9rem}
button{font:inherit;font-size:.85rem;padding:.45rem .8rem;border-radius:.5rem;border:1px solid var(--accent);background:var(--accent);color:var(--accent-fg);cursor:pointer;white-space:nowrap}
details{border:1px solid var(--line);border-radius:.6rem;background:var(--card);margin:.5rem 0}summary{cursor:pointer;padding:.7rem .9rem;font-weight:600}
details>div{padding:0 .9rem .8rem}pre{margin:.4rem 0;padding:.6rem .7rem;border-radius:.5rem;background:var(--code);overflow-x:auto;font-size:.85rem}
ol{margin:.3rem 0;padding-left:1.3rem}li{margin:.15rem 0}code{font-size:.9em}.badge{display:inline-block;font-size:.75rem;font-weight:600;border:1px solid var(--line);border-radius:999px;padding:.05rem .5rem;margin-left:.4rem;vertical-align:middle}
footer{margin-top:2.5rem;font-size:.8rem}`;

/** The landing page; `nonce` allows the one inline script (copy buttons). */
export function landingPage(v: LandingView, nonce: string): string {
  const name = esc(v.serverName || v.serverSlug);
  const url = esc(v.url);
  const slug = esc(v.serverSlug);
  const cursorJson = esc(JSON.stringify({ mcpServers: { [v.serverSlug]: { url: v.url } } }, null, 2));
  const signIn =
    v.access === 'customers'
      ? `When your agent connects, a browser window asks you to sign in with your ${name} account. Your password goes to ${name} only; the agent never sees it, and it acts as you, with your access.`
      : `This service is for members of ${esc(v.organization)}. When your agent connects, a browser window asks you to sign in with your Neurouter account${v.perUser ? `, and later with your ${name} account when the agent first needs it` : ''}.`;
  const copy = (id: string, text: string) => `<div class="url"><code id="${id}">${text}</code><button type="button" data-copy="${id}">Copy</button></div>`;
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="robots" content="noindex"><title>${name}: set up your AI agent</title><style>${STYLE}</style></head>
<body><main>
<h1>Use ${name} from your AI agent${v.production ? '' : `<span class="badge">${esc(v.environmentName)}</span>`}</h1>
${v.description ? `<p class="lead muted">${esc(v.description.slice(0, 400))}</p>` : ''}
<section class="card" style="margin-top:1.5rem"><strong>MCP server URL</strong>${copy('u', url)}
<p class="muted" style="margin:.6rem 0 0;font-size:.9rem">${signIn}</p></section>
<h2>Add it to your agent</h2>
<details open><summary>Claude Code</summary><div>
${copy('cc', `claude mcp add --transport http ${slug} ${url}`)}
<p>Then run <code>/mcp</code> in Claude Code and follow the sign-in in your browser.</p></div></details>
<details><summary>Claude (web and desktop)</summary><div><ol>
<li>Open <strong>Customize › Connectors</strong>, choose <strong>+ Add</strong>, then <strong>Add custom connector</strong>.</li>
<li>Name it ${name}, paste the URL above, and choose <strong>Continue</strong>; sign in when asked.</li></ol>
<p class="muted">On Team and Enterprise plans an owner adds the connector under <strong>Organization settings › Connectors</strong> first; members then choose <strong>Connect</strong>.</p></div></details>
<details><summary>ChatGPT</summary><div><ol>
<li>Open <strong>Plugins</strong>, choose <strong>+</strong>, then <strong>Add custom MCP server</strong>.</li>
<li>Paste the URL above, set authentication to <strong>OAuth</strong>, and create it; sign in when asked.</li></ol>
<p class="muted">Custom MCP servers need a ChatGPT plan that allows them (Business, Enterprise or Edu).</p></div></details>
<details><summary>Cursor</summary><div>
<p>Add this to <code>~/.cursor/mcp.json</code> (or <code>.cursor/mcp.json</code> in a project), then sign in when Cursor asks:</p><pre id="cu">${cursorJson}</pre><button type="button" data-copy="cu">Copy</button></div></details>
<details><summary>VS Code (GitHub Copilot)</summary><div><ol>
<li>Run <strong>MCP: Add Server</strong> from the Command Palette and choose <strong>HTTP</strong>.</li>
<li>Paste the URL above; sign in when VS Code asks.</li></ol></div></details>
<details><summary>Other agents</summary><div><p>Any MCP client that supports remote servers (Streamable HTTP) with OAuth sign-in: add the URL above.</p></div></details>
<footer class="muted">${name} is provided by ${esc(v.organization)} through Neurouter.</footer>
</main>
<script nonce="${nonce}">document.querySelectorAll('[data-copy]').forEach(function(b){b.addEventListener('click',function(){var t=document.getElementById(b.getAttribute('data-copy')).textContent;navigator.clipboard.writeText(t).then(function(){var o=b.textContent;b.textContent='Copied';setTimeout(function(){b.textContent=o},1500)})})})</script>
</body></html>`;
}

/** A browser asking for the page (not an MCP client): GET, no credential, HTML accepted, no event stream. */
export function wantsLandingPage(method: string, accept: string | undefined, authorization: string | undefined): boolean {
  if (method !== 'GET' || authorization) return false;
  const a = (accept ?? '').toLowerCase();
  return a.includes('text/html') && !a.includes('text/event-stream');
}
