// Review only. Deployment binds REVIEW to the isolated review KV and REV to a Git commit.
const names = new Map(Object.entries({
  'sources.json':'sources', 'textes.json':'textes',
  'derniere-verification.json':'verification', 'etat-ue25.json':'status'
}));
const assets = new Set(['index.html','index.css','courses.js','textes.js','theme.js','sources-format.js','manifest.webmanifest','icons/favicon-32.png','icons/apple-touch-icon.png','icons/icon-192.png','icons/icon-512.png','icons/icon-maskable-512.png']);
const types = {html:'text/html',css:'text/css',js:'application/javascript',webmanifest:'application/manifest+json',png:'image/png'};
const noCache = {'Cache-Control':'no-store','X-Robots-Tag':'noindex, nofollow'};
export default {
  async fetch(request, env) {
    const u = new URL(request.url);
    if (!['GET','HEAD'].includes(request.method)) return new Response(null,{status:405});
    const key = u.pathname.slice(1) || 'index.html';
    if (names.has(key) || key === 'version.json') {
      const headers = {...noCache,'Content-Type':'application/json; charset=utf-8','X-TMP-Environment':'recette'};
      if (key === 'version.json') {
        const source = await env.REVIEW.get('sources');
        if (!source) return new Response(null,{status:503,headers});
        const bytes = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(env.REV + '\n' + source));
        const version = Array.from(new Uint8Array(bytes), x => x.toString(16).padStart(2,'0')).join('').slice(0,20);
        return new Response(request.method==='HEAD'?null:JSON.stringify({version}),{headers});
      }
      const value = await env.REVIEW.get(names.get(key));
      return new Response(request.method==='HEAD'?null:value,{status:value===null?404:200,headers});
    }
    if (!assets.has(key) || !/^[a-f0-9]{40}$/.test(env.REV)) return new Response(null,{status:404,headers:noCache});
    const response = await fetch('https://raw.githubusercontent.com/TMP-Moodle/ssu/'+env.REV+'/'+key,{redirect:'error'});
    const ext = key.split('.').at(-1);
    return new Response(request.method==='HEAD'?null:response.body,{status:response.status,headers:{...noCache,'Content-Type':types[ext]+(ext==='png'?'':'; charset=utf-8'),'X-TMP-Environment':'recette','X-TMP-Revision':env.REV}});
  }
};
