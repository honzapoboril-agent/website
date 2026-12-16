import assert from 'node:assert/strict'
import test from 'node:test'
import { prepareArticleAudio, setArticleAudio } from '../scripts/article-audio.ts'

const article = `---
title: Jak funguje Lightning?
authors: [jana, petr]
thumbnail: /uvod.jpg
---

## Platební kanál

Přečti si [**příklad**](https://example.org/stare) a vyzkoušej si ho.

![Schéma](/schema.png)

::note
Poplatek se může lišit.
::
`

const people = new Map([
  ['jana', '---\ntitle: Jana Nováková\navatar: /jana.webp\ndonateLnAddress: jana@example.org\n---\n\nJana píše o **Bitcoinu**.'],
  ['petr', '---\ntitle: Petr Novák\n---\n'],
])
const readAuthor = async (id: string) => people.get(id)
const audio = { url: 'https://files.example.org/article.m4a', duration: 301, length: 2428811 }
const podcastSupport = 'tvorbu podcastu a audio verzí článků na LN adrese podcast@jednadvacet.org. K poslechu můžeš použít i podcastovou aplikaci podporující streamování satů přes Value for Value.'

test('přepis čte titulek, jména, tělo článku a medailonky v redakčním pořadí', async () => {
  const { text } = await prepareArticleAudio(article, readAuthor)
  assert.equal(text, [
    'Jak funguje Lightning?',
    'Autoři Jana Nováková a Petr Novák.',
    'Platební kanál',
    'Přečti si příklad a vyzkoušej si ho.',
    'Poplatek se může lišit.',
    'O autorech.',
    'Jana Nováková. Jana píše o Bitcoinu.',
    'Petr Novák.',
    `Líbí se ti článek? Přes Lightning můžeš podpořit: Jana Nováková na adrese jana@example.org. Podpoř také ${podcastSupport}`,
  ].join('\n\n'))

  const singleAuthor = await prepareArticleAudio(article.replace('Lightning?', 'Lightning').replace('[jana, petr]', '[jana]'), readAuthor)
  assert.ok(singleAuthor.text.startsWith('Jak funguje Lightning.\n\nAutor Jana Nováková.\n\n'))
  assert.match(singleAuthor.text, /\n\nO autorovi\.\n\nJana Nováková\./)
  const noAuthor = await prepareArticleAudio(article.replace('authors: [jana, petr]\n', ''), readAuthor)
  assert.doesNotMatch(noAuthor.text, /Autor|O autor/)
})

test('výzva nabízí podporu jen autorům s adresou a vždy nabízí podporu podcastu', async () => {
  const singleAuthor = await prepareArticleAudio(article.replace('[jana, petr]', '[jana]'), readAuthor)
  assert.ok(singleAuthor.text.endsWith(`Líbí se ti článek? Podpoř autora na LN adrese jana@example.org. Podpoř také ${podcastSupport}`))

  const noAddress = await prepareArticleAudio(article.replace('[jana, petr]', '[petr]'), readAuthor)
  assert.equal(noAddress.text.split('\n\n').at(-1), `Podpoř ${podcastSupport}`)

  const bothDonate = await prepareArticleAudio(article, async id => id === 'petr'
    ? '---\ntitle: Petr Novák\ndonateLnAddress: petr@example.org\n---\n'
    : readAuthor(id))
  assert.ok(bothDonate.text.endsWith(`Líbí se ti článek? Přes Lightning můžeš podpořit: Jana Nováková na adrese jana@example.org a Petr Novák na adrese petr@example.org. Podpoř také ${podcastSupport}`))
})

test('změna nečtených metadat a adresy odkazu nemění text; změna medailonku ano', async () => {
  const before = await prepareArticleAudio(article, readAuthor)
  const updated = setArticleAudio(article.replace('/uvod.jpg', '/novy.jpg').replace('/stare', '/nove'), audio)
  const after = await prepareArticleAudio(updated, async id => (await readAuthor(id))?.replace('/jana.webp', '/nova.webp'))
  assert.equal(after.text, before.text)
  assert.equal(after.audio, audio.url)
  assert.equal(after.audioDuration, audio.duration)
  assert.equal(after.audioLength, audio.length)
  const changedBio = await prepareArticleAudio(updated, async id => (await readAuthor(id))?.replace('Bitcoinu', 'technologiích'))
  assert.notEqual(changedBio.text, before.text)
})

test('schválení mění jen hodnotu audio a zachová formát souboru', () => {
  const original = '---\r\ntitle: Titulek\r\naudio: https://example.org/old.mp3 # komentář\r\n---\r\n\r\nText.'
  const updated = setArticleAudio(original, audio)
  assert.equal(updated, original.replace('https://example.org/old.mp3', JSON.stringify(audio.url))
    .replace('\r\n---', `\r\naudioDuration: ${audio.duration}\r\naudioLength: ${audio.length}\r\n---`))
  assert.equal(setArticleAudio(updated, audio), updated)
})
