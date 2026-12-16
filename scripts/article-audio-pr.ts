import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { appendFile, readFile } from 'node:fs/promises'
import { DeleteObjectCommand, GetObjectCommand, HeadObjectCommand, PutObjectCommand, S3Client } from '@aws-sdk/client-s3'
import { publicFileStorage } from '../shared/data/publicFileStorage.ts'
import { generateArticleAudio, prepareArticleAudio, setArticleAudio } from './article-audio.ts'
import type { ArticleAudio } from './article-audio.ts'

interface PullRequest {
  state: string
  html_url: string
  base: { ref: string, sha: string }
  head: { ref: string, sha: string, repo: { id: number } | null }
}

interface User {
  id: number
  login: string
  type: string
}

interface Comment {
  id: number
  body: string
  user: User
}

interface State {
  hash?: string
  attempt?: 'running' | 'failed'
  audio?: ArticleAudio
  approval?: string
}

const articlePath = /^content\/blog-articles\/(\d{8}\.[a-z0-9][a-z0-9_-]*\.mdc?)$/
const commandPattern = /^\/audio (generate|approve) (\d{8}\.[a-z0-9][a-z0-9_-]*\.mdc?) ([0-9a-f]{12})$/
const statePattern = /^<!-- article-audio:(\d{8}\.[a-z0-9][a-z0-9_-]*\.mdc?) ({[^\n]*}) -->\n/

function hashText(text: string) {
  return createHash('sha256').update(text).digest('hex')
}

function recordingKey(file: string) {
  return `article-audio/${file.split('.')[1]}`
}

function escapeHtml(text: string) {
  return text.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;')
}

function git(args: string[], env = process.env) {
  return execFileSync('git', args, { env, encoding: 'utf8', maxBuffer: 8 * 1024 * 1024 })
}

function readDocument(revision: string, path: string) {
  const entry = git(['ls-tree', '-z', revision, '--', path])
  const blob = /^100(?:644|755) blob ([a-f0-9]+)\t/.exec(entry)?.[1]
  if (!blob) return
  if (Number(git(['cat-file', '-s', blob])) > 1024 * 1024) throw new Error('Markdown překročil velikost 1 MiB.')
  return git(['cat-file', 'blob', blob])
}

function prepareAt(revision: string, source: string) {
  return prepareArticleAudio(source, async id => readDocument(revision, `content/people/${id}.md`))
}

function storage() {
  const {
    CLOUDFLARE_ACCOUNT_ID: accountId,
    R2_ACCESS_KEY_ID: accessKeyId,
    R2_SECRET_ACCESS_KEY: secretAccessKey,
  } = process.env
  const { bucketName: bucket, baseUrl } = publicFileStorage
  if (!accountId || !/^[a-f0-9]{32}$/.test(accountId) || !accessKeyId || !secretAccessKey) {
    throw new Error('Chybí nastavení R2 pro audioverze.')
  }
  const client = new S3Client({
    region: 'auto',
    endpoint: `https://${accountId}.r2.cloudflarestorage.com`,
    credentials: { accessKeyId, secretAccessKey },
    requestChecksumCalculation: 'WHEN_REQUIRED',
    responseChecksumValidation: 'WHEN_REQUIRED',
  })
  return {
    url: (key: string) => `${baseUrl}/${key}`,
    async head(key: string) {
      try {
        return await client.send(new HeadObjectCommand({ Bucket: bucket, Key: key }), { abortSignal: AbortSignal.timeout(30_000) })
      } catch (error) {
        if ((error as { $metadata?: { httpStatusCode?: number } }).$metadata?.httpStatusCode === 404) return
        throw new Error('Ověření objektu v R2 selhalo.')
      }
    },
    async upload(key: string, body: Buffer | string, contentType: string, metadata: Record<string, string>, etag?: string) {
      try {
        await client.send(new PutObjectCommand({
          Bucket: bucket, Key: key, Body: body, ContentType: contentType, Metadata: metadata,
          ...(etag ? { IfMatch: etag } : { IfNoneMatch: '*' }),
          CacheControl: 'public, no-cache',
        }), { abortSignal: AbortSignal.timeout(120_000) })
      } catch {
        throw new Error('Uložení objektu do R2 selhalo.')
      }
    },
    async read(key: string) {
      const object = await client.send(new GetObjectCommand({ Bucket: bucket, Key: key }), { abortSignal: AbortSignal.timeout(120_000) })
      if (!object.Body) throw new Error('Náhled nahrávky v R2 chybí.')
      return { body: Buffer.from(await object.Body.transformToByteArray()), metadata: object.Metadata }
    },
    async remove(key: string) {
      await client.send(new DeleteObjectCommand({ Bucket: bucket, Key: key }), { abortSignal: AbortSignal.timeout(30_000) })
    },
  }
}

async function prepareRecording(key: string, text: string, hash: string, preview = false): Promise<ArticleAudio> {
  const r2 = storage()
  const object = `${key}.m4a`
  const head = await r2.head(object)
  if (head?.Metadata?.hash !== hash) {
    if (head && !preview) throw new Error('Na této adrese už je jiná nahrávka. Změnu schval v PR článku.')
    const { body, duration } = await generateArticleAudio(text)
    await r2.upload(object, body, 'audio/mp4', { duration: String(duration), hash }, head?.ETag)
  }
  return verifyRecording(r2, object, hash)
}

async function verifyRecording(r2: ReturnType<typeof storage>, object: string, hash: string): Promise<ArticleAudio> {
  const head = await r2.head(object)
  if (head?.Metadata?.hash !== hash) throw new Error('Nahrávka v R2 neodpovídá schválenému textu.')
  const duration = Number(head?.Metadata?.duration)
  const length = head?.ContentLength ?? 0
  if (!Number.isSafeInteger(duration) || duration <= 0 || !Number.isSafeInteger(length) || length <= 0) {
    throw new Error('U nahrávky v R2 chybí délka nebo velikost.')
  }
  const url = r2.url(object)
  const publicAudio = await fetch(url, { method: 'HEAD', signal: AbortSignal.timeout(30_000), redirect: 'error' })
  if (!publicAudio.ok || publicAudio.headers.get('content-type')?.split(';')[0] !== 'audio/mp4') {
    throw new Error('Nahrávka není dostupná z veřejné adresy R2 jako audio/mp4.')
  }
  return { url, duration, length }
}

async function publishRecording(key: string, preview: string, hash: string, audio: ArticleAudio) {
  const r2 = storage()
  const object = `${key}.m4a`
  const head = await r2.head(object)
  if (head?.Metadata?.hash !== hash) {
    const { body, metadata } = await r2.read(`${preview}.m4a`)
    if (metadata?.hash !== hash || body.length !== audio.length || Number(metadata.duration) !== audio.duration) {
      throw new Error('Náhled v R2 neodpovídá schvalované nahrávce.')
    }
    await r2.upload(object, body, 'audio/mp4', metadata, head?.ETag)
  }
  return verifyRecording(r2, object, hash)
}

async function transcriptPreview(text: string, key: string, hash: string) {
  const preview = `<details>\n<summary>Zobrazit text k předčítání</summary>\n\n<pre>${escapeHtml(text)}</pre>\n\n</details>`
  if (Buffer.byteLength(preview) <= 58_000) return preview
  const r2 = storage()
  const head = await r2.head(`${key}.txt`)
  if (head?.Metadata?.hash !== hash) {
    await r2.upload(`${key}.txt`, text, 'text/plain; charset=utf-8', { hash }, head?.ETag)
  }
  return `<details>\n<summary>Zobrazit ukázku textu k předčítání</summary>\n\n<pre>${escapeHtml(text.slice(0, 2_000))}…</pre>\n\n[Otevři celý text](${r2.url(`${key}.txt`)})\n\n</details>`
}

function githubClient(token: string) {
  const api = process.env.GITHUB_API_URL ?? 'https://api.github.com'
  async function request(path: string, method = 'GET', body?: unknown) {
    return fetch(`${api}${path}`, {
      method,
      headers: {
        Accept: 'application/vnd.github+json',
        Authorization: `Bearer ${token}`,
        'Content-Type': 'application/json',
      },
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: AbortSignal.timeout(30_000),
      redirect: 'error',
    })
  }
  async function json<T>(path: string, method = 'GET', body?: unknown): Promise<T> {
    const response = await request(path, method, body)
    if (!response.ok) throw new Error(`GitHub API: HTTP ${response.status} (${method}).`)
    return response.json() as Promise<T>
  }
  async function* pages<T>(path: string) {
    for (let page = 1; ; page++) {
      const response = await request(`${path}?per_page=100&page=${page}`)
      if (!response.ok) throw new Error(`GitHub API: HTTP ${response.status} (GET).`)
      yield* await response.json() as T[]
      if (!response.headers.get('link')?.includes('rel="next"')) return
    }
  }
  async function commitAudio(repo: string, branch: string, expectedHeadOid: string, path: string, updated: string) {
    const result = await json<{ data?: { createCommitOnBranch?: { commit?: { url: string } } } }>('/graphql', 'POST', {
      query: `mutation($input: CreateCommitOnBranchInput!) {
        createCommitOnBranch(input: $input) { commit { url } }
      }`,
      variables: { input: {
        branch: { repositoryNameWithOwner: repo, branchName: branch },
        expectedHeadOid,
        message: { headline: 'content: přidej audioverzi článku' },
        fileChanges: { additions: [{ path, contents: Buffer.from(updated).toString('base64') }] },
      } },
    })
    return result.data?.createCommitOnBranch?.commit?.url
  }
  return { request, json, pages, commitAudio }
}

type GitHub = ReturnType<typeof githubClient>

async function writeAccess(github: GitHub, repoApi: string, user: User) {
  if (user.type !== 'User') return false
  const response = await github.request(`${repoApi}/collaborators/${encodeURIComponent(user.login)}/permission`)
  if (!response.ok && response.status !== 404) throw new Error(`Ověření oprávnění: HTTP ${response.status}.`)
  return response.ok && ['write', 'maintain', 'admin'].includes((await response.json()).permission)
}

async function contributor(github: GitHub, repoApi: string, actor: User) {
  if (actor.type !== 'User') return false
  for await (const user of github.pages<User>(`${repoApi}/contributors`)) {
    if (user.id === actor.id) return true
  }
  return false
}

async function openAudioPull(github: GitHub, repo: string, base: string, file: string, approval?: string) {
  const path = `content/blog-articles/${file}`
  if (!articlePath.test(path)) throw new Error('Zadej název souboru článku, například 20261204.nazev-clanku.md.')
  const revision = git(['rev-parse', 'HEAD']).trim()
  const source = readDocument(revision, path)
  if (!source) throw new Error('Článek na výchozí větvi neexistuje.')
  const article = await prepareAt(revision, source)
  if (article.audio) {
    console.log('Článek už má audioverzi.')
    return
  }

  const hash = hashText(article.text)
  const version = hash.slice(0, 12)
  if (!approval || approval !== version) {
    const summary = process.env.GITHUB_STEP_SUMMARY
    if (!summary) throw new Error('Chybí cesta k souhrnu běhu GitHub Actions.')
    const preview = [
      '## Text k předčítání',
      `Po kontrole textu spusť workflow znovu pro \`${file}\` a do pole \`approval\` vlož \`${version}\`.`,
      `<pre>${escapeHtml(article.text)}</pre>`,
      '',
    ].join('\n\n')
    if (Buffer.byteLength(preview) > 1_000_000) throw new Error('Text je příliš dlouhý pro náhled v souhrnu běhu.')
    await appendFile(summary, preview)
    if (approval) throw new Error('Text se změnil nebo kód nesouhlasí. Zkontroluj aktuální náhled v souhrnu běhu.')
    return
  }

  const repoApi = `/repos/${repo}`
  const branch = `content/article-audio/${file}-${version}`
  const head = encodeURIComponent(`${repo.split('/')[0]}:${branch}`)
  const prs = await github.json<PullRequest[]>(`${repoApi}/pulls?state=all&head=${head}&base=${encodeURIComponent(base)}`)
  const open = prs.find(pr => pr.state === 'open')
  if (open) {
    console.log(open.html_url)
    return
  }
  if (prs.length) throw new Error('Návrh pro tuto revizi už byl zavřen. Pokud ho chceš znovu posoudit, otevři původní PR.')

  const key = recordingKey(file)
  const audio = await prepareRecording(key, article.text, hash)
  const preview = await transcriptPreview(article.text, key, hash)
  const currentBase = await github.json<{ object: { sha: string } }>(`${repoApi}/git/ref/heads/${base}`)
  if (currentBase.object.sha !== revision) throw new Error('Výchozí větev se mezitím změnila. Spusť workflow znovu.')

  const ref = `${repoApi}/git/ref/heads/${branch}`
  const existing = await github.request(ref)
  let sha: string
  if (existing.status === 404) {
    await github.json(`${repoApi}/git/refs`, 'POST', { ref: `refs/heads/${branch}`, sha: revision })
    sha = revision
  } else {
    if (!existing.ok) throw new Error(`Načtení větve: HTTP ${existing.status}.`)
    sha = (await existing.json()).object.sha
  }
  const updated = setArticleAudio(source, audio)
  let branchSource = source
  if (sha !== revision) {
    // Recover a retry after branch creation or after the commit succeeded.
    const committed = await github.json<{ content: string }>(`${repoApi}/contents/${path}?ref=${sha}`)
    branchSource = Buffer.from(committed.content, 'base64').toString('utf8')
    if (branchSource !== updated && branchSource !== source) {
      throw new Error('Existující větev obsahuje jiné změny.')
    }
  }
  if (branchSource !== updated && !await github.commitAudio(repo, branch, sha, path, updated)) {
    throw new Error('Audio metadata se nepodařilo zapsat.')
  }
  const pr = await github.json<PullRequest>(`${repoApi}/pulls`, 'POST', {
    title: `content: audioverze — ${article.title.replace(/\s+/g, ' ').slice(0, 180)}`,
    head: branch, base,
    body: `[Poslechni si nahrávku](${audio.url}). Pokud je v pořádku, sluč tento PR.\n\n${preview}`,
  })
  console.log(pr.html_url)
}

async function main() {
  const { GITHUB_TOKEN: token, GITHUB_REPOSITORY: repo, GITHUB_EVENT_PATH: eventPath } = process.env
  if (!token || !repo || !eventPath) throw new Error('Skript je určený pro GitHub Actions.')
  const event = JSON.parse(await readFile(eventPath, 'utf8')) as {
    number?: number
    issue?: { number: number }
    comment?: Comment
    inputs?: { article?: string, approval?: string }
    repository: { id: number, default_branch: string }
  }
  const github = githubClient(token)
  if (process.env.GITHUB_EVENT_NAME === 'workflow_dispatch') {
    const article = event.inputs?.article?.trim()
    if (!article || process.env.GITHUB_REF !== `refs/heads/${event.repository.default_branch}`) {
      throw new Error('Spusť workflow z výchozí větve a zadej článek.')
    }
    return openAudioPull(github, repo, event.repository.default_branch, article, event.inputs?.approval?.trim())
  }
  const number = event.issue?.number ?? event.number
  if (!Number.isSafeInteger(number) || !number || number < 1) throw new Error('Chybí číslo PR.')

  const command = event.comment?.body.trim().match(commandPattern)
  if (event.comment && (!command || event.comment.user.type !== 'User')) return
  const repoApi = `/repos/${repo}`
  const commentsApi = `${repoApi}/issues/${number}/comments`
  const getPull = () => github.json<PullRequest>(`${repoApi}/pulls/${number}`)
  const pr = await getPull()
  if (pr.state !== 'open' || pr.base.ref !== event.repository.default_branch) return

  if (command && event.comment) {
    const actor = event.comment.user
    if (!await writeAccess(github, repoApi, actor) && (command[1] === 'approve' || !await contributor(github, repoApi, actor))) {
      return
    }
  }

  const reply = (text: string) => github.json<Comment>(commentsApi, 'POST', { body: text })
  git(['fetch', '--no-tags', 'origin', pr.base.sha, `+refs/pull/${number}/head:refs/article-audio/head`], {
    ...process.env,
    GIT_CONFIG_COUNT: '1',
    GIT_CONFIG_KEY_0: 'http.extraHeader',
    GIT_CONFIG_VALUE_0: `AUTHORIZATION: basic ${Buffer.from(`x-access-token:${token}`).toString('base64')}`,
  })
  if (git(['rev-parse', 'refs/article-audio/head']).trim() !== pr.head.sha) {
    if (command) await reply('Větev PR se právě změnila. Zkontroluj aktuální náhled audioverze a zkus příkaz znovu.')
    return
  }

  const base = git(['merge-base', pr.base.sha, pr.head.sha]).trim()
  const files = new Set(git(['diff', '--name-only', '--no-renames', '-z', base, pr.head.sha, '--', 'content/blog-articles/'])
    .split('\0').map(path => articlePath.exec(path)?.[1]).filter((file): file is string => !!file))
  const comments = new Map<string, { comment: Comment, state: State }>()
  for await (const comment of github.pages<Comment>(commentsApi)) {
    if (comment.user.login !== 'github-actions[bot]' || comment.user.type !== 'Bot') continue
    const match = statePattern.exec(comment.body)
    if (match) comments.set(match[1]!, { comment, state: JSON.parse(match[2]!) as State })
  }

  async function update(file: string, state: State, text: string) {
    const body = `<!-- article-audio:${file} ${JSON.stringify(state)} -->\n${text}`
    const existing = comments.get(file)
    if (existing?.comment.body === body) return
    const comment = existing
      ? await github.json<Comment>(`${repoApi}/issues/comments/${existing.comment.id}`, 'PATCH', { body })
      : await reply(body)
    comments.set(file, { comment, state })
  }

  if (command && !files.has(command[2]!)) {
    await reply('Tento článek už v PR nemá změny. Příkaz jsem nepoužil.')
    return
  }

  let failed = false
  for (const file of command ? [command[2]!] : new Set([...files, ...comments.keys()])) {
    const path = `content/blog-articles/${file}`
    const previous = comments.get(file)?.state
    const heading = `**🎧 Audioverze článku \`${file}\`**`
    try {
      const source = files.has(file) ? readDocument(pr.head.sha, path) : undefined
      let current, original
      try {
        current = source === undefined ? undefined : await prepareAt(pr.head.sha, source)
        const originalSource = current ? readDocument(base, path) : undefined
        original = originalSource === undefined ? undefined : await prepareAt(base, originalSource)
      } catch (error) {
        await update(file, {}, `${heading}\n\nText k předčítání se nepodařilo připravit. Zkontroluj záhlaví článku a profily autorů. Podrobnosti najdeš v GitHub Actions.`)
        throw error
      }
      if (!current || current.text === original?.text) {
        if (command) await reply('Článek už nemá změnu textu k předčítání. Příkaz jsem nepoužil.')
        if (previous) {
          const note = current && current.audio !== original?.audio
            ? ' Pokud odkaz `audio` zůstal z jiné verze textu, vrať původní hodnotu.'
            : ''
          await update(file, {}, `${heading}\n\nČlánek už nemá změnu textu k předčítání.${note}`)
        }
        continue
      }

      const hash = hashText(current.text)
      const version = hash.slice(0, 12)
      if (command && (version !== command[3] || previous?.hash !== hash)) {
        await reply('Text k předčítání se změnil. Zkontroluj aktuální náhled a použij příkaz z něj.')
        continue
      }
      const key = recordingKey(file)
      const draft = `${key}.pr-${number}`
      const state: State = previous && previous.hash === hash ? { ...previous } : { hash }
      const preview = await transcriptPreview(current.text, draft, hash)

      const generate = `\`/audio generate ${file} ${version}\``
      const approve = `\`/audio approve ${file} ${version}\``
      const generateHelp = `Pokud text sedí, schval jeho vygenerování novým komentářem ${generate}. Příkaz může použít contributor nebo člověk s právem zápisu. Po změně čteného textu schval jeho novou verzi.`
      // Use a code span wide enough to display the title literally, including backticks.
      const title = current.title.replace(/\s+/g, ' ').slice(0, 180)
      const fence = '`'.repeat(1 + Math.max(0, ...(title.match(/`+/g) ?? []).map(run => run.length)))
      const articleHeading = `**🎧 Audioverze článku ${fence} ${title} ${fence}**`
      const show = (message: string, help = '') => update(file, state, [articleHeading, message, preview, help].filter(Boolean).join('\n\n'))
      const matchesAudio = (audio: ArticleAudio) => current.audio === audio.url &&
        current.audioDuration === audio.duration && current.audioLength === audio.length

      if (command?.[1] === 'approve') {
        if (!state.audio) {
          await reply('Pro tento text zatím není připravená nahrávka.')
          continue
        }
        const latest = await getPull()
        if (latest.state !== 'open' || latest.head.sha !== pr.head.sha) {
          await reply('Větev PR se právě změnila. Zkontroluj náhled audioverze a zkus příkaz znovu.')
          continue
        }
        const audio = state.approval ? state.audio : await publishRecording(key, draft, hash, state.audio)
        state.audio = audio
        if (!matchesAudio(audio)) {
          if (pr.head.repo?.id !== event.repository.id) {
            state.approval = 'manual'
          } else {
            state.approval = await github.commitAudio(repo, pr.head.ref, pr.head.sha, path, setArticleAudio(source!, audio))
            if (!state.approval) {
              await reply('Odkaz se nepodařilo zapsat. Zkontroluj, že se větev mezitím nezměnila a že do ní může GitHub Actions zapisovat, a zkus příkaz znovu.')
              failed = true
              continue
            }
          }
        }
        await storage().remove(`${draft}.m4a`).catch(() => console.warn('Náhled v R2 se nepodařilo odstranit.'))
      }

      if (!state.audio && command?.[1] === 'generate') {
        state.attempt = 'running'
        await show('Právě připravuju nahrávku.', `Pokud se běh přerušil, můžeš ho zkusit znovu příkazem ${generate}.`)
        try {
          state.audio = await prepareRecording(draft, current.text, hash, true)
          delete state.attempt
        } catch (error) {
          state.attempt = 'failed'
          await show('Nahrávku se nepodařilo připravit.', `Po vyřešení chyby v GitHub Actions zkus znovu ${generate}.`)
          throw error
        }
      }

      if (!state.audio) {
        if (!state.attempt) await show('Článek by měl mít audioverzi. Zkontroluj text k předčítání a pak povol generování.', generateHelp)
        continue
      }

      const { url, duration, length } = state.audio
      const download = `[Poslechni si nahrávku](${url}).`
      if (state.approval === 'manual' && !matchesAudio(state.audio)) {
        await show(`Nahrávka je schválená. ${download}`, [
          'Do větve forku nemůžu zapsat. Do záhlaví Markdownu mezi řádky `---` přidej nebo uprav tyto údaje a commitni je do PR:',
          `\`\`\`yaml\naudio: ${JSON.stringify(url)}\naudioDuration: ${duration}\naudioLength: ${length}\n\`\`\``,
        ].join('\n\n'))
      } else if (matchesAudio(state.audio) || (command?.[1] === 'approve' && state.approval)) {
        const commit = state.approval && state.approval !== 'manual' ? ` [Commit s odkazem](${state.approval}).` : ''
        await show(`Odkaz na audioverzi je zapsaný v článku. ${download}${commit}`)
      } else {
        await show(`Audioverze je připravená. ${download}`, `Pokud je v pořádku, napiš do nového komentáře ${approve}. Schválit ji může redaktor s právem zápisu. Pak doplním \`audio\` do článku, nebo u forku ukážu, který řádek máš doplnit.`)
      }
    } catch (error) {
      console.error(`[article-audio] ${file}: ${error instanceof Error ? error.message : 'Běh selhal.'}`)
      failed = true
      if (command) await reply('Příkaz se nepodařilo dokončit. Podrobnosti jsou v běhu GitHub Actions.')
    }
  }
  if (failed) process.exitCode = 1
}

await main()
