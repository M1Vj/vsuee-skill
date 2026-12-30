import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import os from 'node:os';
import fs from 'node:fs/promises';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import {
  MoodleClient,
  getExtensionFromMimeType,
  matchesType,
  asyncPool,
  formatIcsDate,
  escapeIcsText,
  foldIcsLine,
  generateIcsCalendar,
  ProgressIndicator,
  sanitizePathSegment,
  resolveContainedPath,
  parseContentDispositionFilename,
  parseCalendarAssignmentDate,
} from '../lib/moodle-client.mjs';

const folderNamesBase = 'https://example.invalid';
const folderNamesUrl = folderNamesBase + '/mod/folder/view.php?id=7';
const folderNamesFiles = [1, 2, 3].map(n => folderNamesBase + '/pluginfile.php/7/work/' + n + '.pdf');
const folderNamesContents = ['first PDF', 'another version of the PDF', 'last PDF'];
const folderNamesFixture = async (t, names, folderUrl = folderNamesUrl, failThird = false) => {
  const client = new MoodleClient();
  client.baseUrl = folderNamesBase;
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'vsuee-folder-names-'));
  t.after(() => fs.rm(dir,{recursive:true,force:true}));
  const seen = [];
  client.fetchWithAuth = async url => {
    seen.push(url);
    if (url === folderUrl) return new Response(names.map((name,i)=>'<span class="fp-filename"><a href="'+folderNamesFiles[i]+'">'+name+'</a></span>').join(''), {headers:{'content-type':'text/html'}});
    if (url === folderNamesBase + '/mod/resource/view.php?id=7') return new Response('', {status:404});
    const i = folderNamesFiles.indexOf(url);
    assert.ok(i>=0, 'unexpected synthetic URL');
    if (failThird && i === 2) return new Response('', {status: 503});
    const bytes=folderNamesContents[i];
    return new Response(bytes,{headers:{'content-type':'application/pdf','content-length':String(Buffer.byteLength(bytes))}});
  };
  client.downloadAssignmentAttachments = async () => {
    seen.push('assignment-probe');
    return { files: [{name:'unrelated.pdf'}] };
  };
  return { client, dir, seen };
};

for (const [name, first, numeric, force, existing, resourceFolder] of [
  ['extension added', 'Report', false, false, false],
  ['exact duplicate', 'Report.pdf', false, false, false],
  ['numeric fallback with force', 'Report', true, true, false],
  ['numeric resource returns a folder listing', 'Report.pdf', true, false, false, true],
  ['first name was already present and skipped', 'Report', false, false, true],
]) {
  test('rejects a duplicate output: '+name, async t => {
    const resourceUrl = folderNamesBase + '/mod/resource/view.php?id=7';
    const folderUrl = resourceFolder ? resourceUrl : folderNamesUrl;
    const { client, dir, seen } = await folderNamesFixture(t, [first, 'Report.pdf', 'Later.pdf'], folderUrl);
    if(existing) await fs.writeFile(path.join(dir,'Report.pdf'),folderNamesContents[0]);
    let failure;
    try { await client.downloadModule(numeric?'7':folderNamesUrl,dir,{force}); }
    catch(err) { failure=err; }
    const actual=await fs.readFile(path.join(dir,'Report.pdf'),'utf8');
    assert.equal(await fs.readFile(path.join(dir, 'Later.pdf'), 'utf8'), folderNamesContents[2]);
    assert.deepEqual({failure:failure?.code, committed:failure?.committedFileCount, bytes:actual, files:(await fs.readdir(dir)).sort(), seen}, {
      failure:'FOLDER_OUTPUT_NAME_COLLISION', committed:existing?1:2, bytes:folderNamesContents[0], files:['Later.pdf','Report.pdf'],
      seen: [...(numeric && !resourceFolder ? [resourceUrl] : []), folderUrl, ...folderNamesFiles],
    });
  });
}

for (const [label, first, force] of [
  ['forced overwrite', 'Report.pdf', true],
  ['skipped existing file', 'Report', false],
]) {
  test('keeps case-only duplicate outputs safe: ' + label, async t => {
    const { client, dir } = await folderNamesFixture(t, [first, 'report.pdf', 'Later.pdf']);
    const original = path.join(dir, 'Report.pdf');
    const alternate = path.join(dir, 'report.pdf');
    await fs.writeFile(original, folderNamesContents[0]);
    const aliasing = await fs.access(alternate).then(() => true, error => {
      assert.equal(error.code, 'ENOENT');
      return false;
    });
    if (force) await fs.unlink(original);

    const download = client.downloadModule(folderNamesUrl, dir, { force });
    if (aliasing) {
      await assert.rejects(download, {
        code: 'FOLDER_OUTPUT_NAME_COLLISION',
        committedFileCount: force ? 2 : 1,
      });
      assert.deepEqual((await fs.readdir(dir)).sort(), ['Later.pdf', 'Report.pdf']);
    } else {
      assert.equal((await download).fileCount, 3);
      assert.equal(await fs.readFile(alternate, 'utf8'), folderNamesContents[1]);
    }
    assert.equal(await fs.readFile(original, 'utf8'), folderNamesContents[0]);
    assert.equal(await fs.readFile(path.join(dir, 'Later.pdf'), 'utf8'), folderNamesContents[2]);
  });
}

test('keeps a duplicate output failure terminal if a later file also fails', async t => {
  const { client, dir, seen } = await folderNamesFixture(t, ['Report', 'Report.pdf', 'Later.pdf'], folderNamesUrl, true);
  await assert.rejects(() => client.downloadModule('7', dir), err => {
    assert.equal(err.code, 'FOLDER_OUTPUT_NAME_COLLISION');
    assert.equal(err.committedFileCount, 1);
    assert.doesNotMatch(err.message, /Report\.pdf/i);
    assert.equal(Object.hasOwn(err, 'outputName'), false);
    assert.match(err.cause?.message ?? '', /503/);
    return true;
  });
  assert.deepEqual(seen, [folderNamesBase + '/mod/resource/view.php?id=7', folderNamesUrl, ...folderNamesFiles]);
  assert.deepEqual(await fs.readdir(dir), ['Report.pdf']);
  assert.equal(await fs.readFile(path.join(dir, 'Report.pdf'), 'utf8'), folderNamesContents[0]);
});

test('keeps distinct output paths and listed count', async t => {
  const {client,dir}=await folderNamesFixture(t,['Report','Other.pdf','Later.pdf']);
  const r=await client.downloadModule(folderNamesUrl,dir);
  assert.equal(r.fileCount,3);
  assert.deepEqual((await fs.readdir(dir)).sort(),['Later.pdf','Other.pdf','Report.pdf']);
  assert.equal(await fs.readFile(path.join(dir,'Report.pdf'),'utf8'),folderNamesContents[0]);
});

test('getExtensionFromMimeType returns correct extensions including media', () => {
  assert.equal(getExtensionFromMimeType('image/png'), '.png');
  assert.equal(getExtensionFromMimeType('image/jpeg; charset=utf-8'), '.jpg');
  assert.equal(getExtensionFromMimeType('image/webp'), '.webp');
  assert.equal(getExtensionFromMimeType('image/svg+xml'), '.svg');
  assert.equal(getExtensionFromMimeType('application/pdf'), '.pdf');
  assert.equal(getExtensionFromMimeType('application/vnd.openxmlformats-officedocument.presentationml.presentation'), '.pptx');
  assert.equal(getExtensionFromMimeType('application/vnd.openxmlformats-officedocument.wordprocessingml.document'), '.docx');
  assert.equal(getExtensionFromMimeType('application/zip'), '.zip');
  assert.equal(getExtensionFromMimeType('application/x-7z-compressed'), '.7z');
  assert.equal(getExtensionFromMimeType('video/webm'), '.webm');
  assert.equal(getExtensionFromMimeType('audio/wav'), '.wav');
  assert.equal(getExtensionFromMimeType('unknown/format'), '');
  assert.equal(getExtensionFromMimeType(null), '');
});

test('matchesType properly matches extensions and aliases', () => {
  assert.equal(matchesType('pdf', 'pdf'), true);
  assert.equal(matchesType('pptx', 'ppt'), true);
  assert.equal(matchesType('ppt', 'pptx'), true);
  assert.equal(matchesType('docx', 'doc'), true);
  assert.equal(matchesType('doc', 'docx'), true);
  assert.equal(matchesType('xlsx', 'xls'), true);
  assert.equal(matchesType('mp4', 'video'), true);
  assert.equal(matchesType('webm', 'video'), true);
  assert.equal(matchesType('mp3', 'audio'), true);
  assert.equal(matchesType('pdf', 'pptx'), false);
  assert.equal(matchesType(null, 'pdf'), false);
  assert.equal(matchesType('pdf', null), true);
});

test('MoodleClient extractImagesFromHtml extracts lazy-loaded, srcset, and content diagrams', () => {
  const client = new MoodleClient();
  const html = `
    <div class="header">
      <img src="https://elearning.vsu.edu.ph/theme/image.php/academi/core/123/vsuseal300.png" alt="Seal" />
      <img src="https://elearning.vsu.edu.ph/pix/spacer.gif" alt="" />
      <img src="https://elearning.vsu.edu.ph/theme/image.php/academi/core/123/icon.png" alt="icon" />
    </div>
    <div class="content">
      <h2>Lesson 1 Architecture</h2>
      <img src="https://elearning.vsu.edu.ph/pluginfile.php/1234/mod_page/content/1/distributed_memory.png" alt="Distributed Architecture Diagram" />
      <img src="https://elearning.vsu.edu.ph/pix/spacer.gif" data-src="https://external.cdn.org/images/matrix_multiplication.jpg" alt="Matrix Flowchart" />
      <picture>
        <source srcset="https://elearning.vsu.edu.ph/pluginfile.php/1234/mod_page/content/1/diagram_2x.webp 2x, https://elearning.vsu.edu.ph/pluginfile.php/1234/mod_page/content/1/diagram_1x.webp 1x">
        <img src="https://elearning.vsu.edu.ph/pluginfile.php/1234/mod_page/content/1/fallback.png" alt="Diagram" />
      </picture>
      <a href="https://elearning.vsu.edu.ph/pluginfile.php/1234/mod_page/content/1/full_graph.svg">View Full Architecture Graph</a>
    </div>
  `;

  // By default, filter out theme icons but include content images (including lazy-loaded and srcset)
  const contentImages = client.extractImagesFromHtml(html, 'https://elearning.vsu.edu.ph/mod/page/view.php?id=123');
  assert.ok(contentImages.some(i => i.url.includes('distributed_memory.png') && i.alt === 'Distributed Architecture Diagram'));
  assert.ok(contentImages.some(i => i.url.includes('matrix_multiplication.jpg')));
  assert.ok(contentImages.some(i => i.url.includes('diagram_1x.webp') || i.url.includes('diagram_2x.webp')));
  assert.ok(contentImages.some(i => i.url.includes('full_graph.svg')));
});

const emptyFolderBase = 'https://example.invalid/moodle';
const emptyFolderUrl = emptyFolderBase + '/mod/folder/view.php?id=7';
const emptyFolderTree = (children = '') => '<div class="box generalbox pt-0 pb-3 foldertree"><div id="folder_tree0" class="filemanager"><ul><li><div class="fp-filename-icon"><span class="fp-icon"><img class="icon" src="/pix/f/folder.svg" alt=""></span><span class="fp-filename">.</span></div>' + children + '</li></ul></div></div>';
const makeEmptyFolderFixture = async (t, html, effective = emptyFolderUrl) => {
  const temp = await fs.mkdtemp(path.join(os.tmpdir(),'vsuee-empty-check-'));
  t.after(() => fs.rm(temp,{recursive:true,force:true}));
  const client = new MoodleClient();
  client.baseUrl = emptyFolderBase;
  const seen=[];
  client.fetchWithAuth = async u => {
    seen.push(u);
    assert.equal(u,emptyFolderUrl);
    const r=new Response(html, {headers:{'content-type':'text/html'}});
    Object.defineProperty(r,'url',{value:effective});
    return r;
  };
  return { client, dest:path.join(temp,'folder'),seen };
};
for (const preexisting of [false,true]) test('accepts a real empty tree; existing directory='+preexisting, async t => {
  const {client,dest,seen}=await makeEmptyFolderFixture(t,emptyFolderTree());
  if(preexisting){await fs.mkdir(dest); await fs.writeFile(path.join(dest,'keep.txt'),'keep');}
  const r=await client.downloadModule(emptyFolderUrl,dest,{force:true});
  assert.deepEqual({isFolder:r.isFolder, skipped:r.skipped, fileCount:r.fileCount, size:r.size},{isFolder:true,skipped:false,fileCount:0,size:0});
  assert.deepEqual(seen, [emptyFolderUrl]); assert.deepEqual(await fs.readdir(dest),preexisting?['keep.txt']:[]);
});
for(const [label,html,effective] of [
  ['commented empty marker', '<!--' + emptyFolderTree() + '-->', emptyFolderUrl],
  ['inert template marker', '<template>' + emptyFolderTree() + '</template>', emptyFolderUrl],
  ['nested inert template marker', '<template><template></template>' + emptyFolderTree() + '</template>', emptyFolderUrl],
  ['inert textarea tree', '<textarea>' + emptyFolderTree() + '</textarea>', emptyFolderUrl],
  ['empty tree in quoted attribute', '<div data-fixture="' + emptyFolderTree().replaceAll('"', "'") + '"></div>', emptyFolderUrl],
  ['foldertree class only in data attribute', emptyFolderTree().replace('class="box generalbox pt-0 pb-3 foldertree"', `data-note=' class="foldertree"'`), emptyFolderUrl],
  ['folder tree manager id only in data attribute', emptyFolderTree().replace('id="folder_tree0"', `data-note=' id="folder_tree0"'`), emptyFolderUrl],
  ['absent final folder URL', emptyFolderTree(), ''],
  ['redirect to different folder', emptyFolderTree(), emptyFolderUrl.replace('id=7', 'id=8')],
  ['ordinary HTML','<html><p>Folder information</p></html>',emptyFolderUrl],
  ['unsupported nested item',emptyFolderTree('<ul><li><a href="/unhandled">Unrecognized item</a></li></ul>'),emptyFolderUrl],
  ['empty descendant directory',emptyFolderTree('<ul><li><div class="fp-filename-icon"><span class="fp-icon"></span><span class="fp-filename">Child</span></div></li></ul>'),emptyFolderUrl],
  ['two roots',emptyFolderTree()+emptyFolderTree(),emptyFolderUrl],
  ['inline redirect to course',emptyFolderTree(),emptyFolderBase+'/course/view.php?id=14'],
])test('rejects '+label,async t=>{
  const {client,dest,seen}=await makeEmptyFolderFixture(t,html,effective); await assert.rejects(client.downloadModule(emptyFolderUrl,dest));
  assert.deepEqual(seen, [emptyFolderUrl]); await assert.rejects(fs.stat(dest),{code:'ENOENT'});
});
test('rejects an existing file even with force',async t=>{
  const {client,dest}=await makeEmptyFolderFixture(t,emptyFolderTree()); await fs.writeFile(dest,'keep');
  await assert.rejects(client.downloadModule(emptyFolderUrl,dest,{force:true}));
  assert.equal(await fs.readFile(dest,'utf8'),'keep');
});


test('empty folder CLI reports zero without an identical-file skip', async t => {
  const temp = await fs.mkdtemp(path.join(os.tmpdir(), 'vsuee-empty-cli-'));
  t.after(() => fs.rm(temp, { recursive: true, force: true }));
  const cliUrl = new URL('../bin/vsuee.mjs', import.meta.url).href;
  const clientUrl = new URL('../lib/moodle-client.mjs', import.meta.url).href;
  for (const [command, json, numeric = false, populated = false] of [
    [['file', emptyFolderUrl], false],
    [['download', '--mod', emptyFolderUrl], false],
    [['file', emptyFolderUrl], true],
    [['download', '--mod', emptyFolderUrl], true],
    [['download', '--mod', '7'], false, true],
    [['download', '--mod', '7'], true, true],
    [['download', '--mod', '7'], false, true, true],
  ]) {
    const mode = (json ? 'json-' : '') + (numeric ? 'numeric-' : '') + (populated ? 'populated-' : '');
    const dest = path.join(temp, mode + command[0]);
    const child = `
      import assert from 'node:assert/strict';
      import { MoodleClient } from ${JSON.stringify(clientUrl)};
      globalThis.fetch = () => { throw new Error('Unexpected network access'); };
      let requested = 0;
      MoodleClient.prototype.init = async function () { this.baseUrl = ${JSON.stringify(emptyFolderBase)}; };
      MoodleClient.prototype.fetchWithAuth = async url => {
        requested++;
        if (${numeric} && requested === 1) {
          assert.equal(url, ${JSON.stringify(emptyFolderBase + '/mod/resource/view.php?id=7')});
          return new Response('', { status: 404 });
        }
        assert.equal(url, ${JSON.stringify(emptyFolderUrl)});
        const response = new Response(${JSON.stringify(emptyFolderTree())}, { headers: { 'content-type': 'text/html' } });
        Object.defineProperty(response, 'url', { value: url });
        return response;
      };
      MoodleClient.prototype.downloadAssignmentAttachments = async () => assert.fail('unexpected assignment lookup');
      if (${populated}) {
        MoodleClient.prototype.downloadModule = async id => {
          assert.equal(id, '7');
          return { id, type: 'folder', savedPath: ${JSON.stringify(dest)}, size: 1024, skipped: false, isFolder: true, fileCount: 1 };
        };
      }
      process.on('beforeExit', () => assert.equal(requested, ${populated ? 0 : numeric ? 2 : 1}));
      process.argv = [process.execPath, 'vsuee', ...${JSON.stringify([...command, '--dest', dest, ...(json ? ['--json'] : [])])}];
      await import(${JSON.stringify(cliUrl)});
    `;
    const env = { ...process.env, HOME: temp, USERPROFILE: temp };
    delete env.NODE_OPTIONS;
    delete env.NODE_TEST_CONTEXT;
    const result = spawnSync(process.execPath, ['--input-type=module', '--eval', child], { env, encoding: 'utf8', timeout: 10_000 });
    assert.ifError(result.error);
    assert.equal(result.status, 0, result.stderr);
    assert.equal(result.stderr, '');
    if (json) {
      const expected = { savedPath: dest, size: 0, skipped: false, isFolder: true, fileCount: 0 };
      assert.deepEqual(JSON.parse(result.stdout), numeric ? { id: '7', type: 'folder', ...expected } : expected);
    } else {
      assert.ok(result.stdout.split('\n').some(line => line.startsWith('Saved to:') && line.trimEnd().endsWith(dest)));
      if (populated) {
        assert.match(result.stdout, /Size:\s+1\.0 KB/);
        assert.doesNotMatch(result.stdout, /0 files \(empty folder\)/);
      } else {
        assert.equal((result.stdout.match(/Downloaded:\s+0 files \(empty folder\)/g) || []).length, 1);
        assert.doesNotMatch(result.stdout, /identical file exists|Size:/);
      }
    }
    if (populated) await assert.rejects(fs.stat(dest), { code: 'ENOENT' });
    else assert.deepEqual(await fs.readdir(dest), []);
  }
});

test('numeric module lookup preserves a temporary folder failure and normal discovery', async t => {
  const host = 'https://example.invalid/moodle';
  const resource = host + '/mod/resource/view.php?id=71';
  const folder = host + '/mod/folder/view.php?id=71';
  const child = host + '/pluginfile.php/71/resource/Sample.pdf';
  const payload = 'synthetic PDF bytes';
  const fallbackResult = { files: [{ name: 'Assignment.pdf' }] };

  for (const entry of [
    { name: 'resource 404 then folder 503', resourceStatus: 404, folderStatus: 503, stop: true },
    { name: 'resource 404 then folder succeeds', resourceStatus: 404, folderStatus: 200, successfulFolder: true },
    { name: 'folder child 503 is not a folder-view 503', resourceStatus: 404, folderStatus: 200, childStatus: 503 },
    { name: 'two missing modules still find an assignment', resourceStatus: 404, folderStatus: 404 },
    { name: 'untyped error text does not change discovery', resourceStatus: 404, rawError: new Error('Synthetic HTTP 503-shaped error') },
    { name: 'other upstream resource status is unchanged', resourceStatus: 403, folderStatus: 503 },
  ]) {
    await t.test(entry.name, async t => {
      const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'vsuee-module-status-'));
      t.after(() => fs.rm(tmp, { recursive: true, force: true }));
      const dest = path.join(tmp, 'download');
      const client = new MoodleClient();
      client.baseUrl = host;
      const ids = [];
      let folderResponse;
      client.fetchWithAuth = async url => {
        ids.push(url);
        if (url === resource) return new Response('', { status: entry.resourceStatus });
        if (url === folder) {
          if (entry.rawError) throw entry.rawError;
          folderResponse = new Response(
            (entry.successfulFolder || entry.childStatus) ? '<span class="fp-filename"><a href="' + child + '">Sample.pdf</a></span>' : '<p>Fixture response</p>',
            { status: entry.folderStatus, headers: { 'content-type': 'text/html' } },
          );
          return folderResponse;
        }
        assert.equal(url, child);
        if (entry.childStatus) return new Response('', { status: entry.childStatus });
        return new Response(payload, { headers: { 'content-type': 'application/pdf' } });
      };
      client.downloadAssignmentAttachments = async id => {
        ids.push('assignment:' + id);
        return fallbackResult;
      };

      if (entry.stop) {
        await assert.rejects(client.downloadModule('71', dest), /folder.*HTTP 503.*try again later/i);
        assert.deepEqual(ids, [resource, folder]);
        assert.equal(folderResponse.bodyUsed, false);
        await assert.rejects(fs.stat(dest), { code: 'ENOENT' });
      } else if (entry.successfulFolder) {
        const result = await client.downloadModule('71', dest);
        assert.equal(result.type, 'folder');
        assert.equal(result.fileCount, 1);
        assert.equal(await fs.readFile(path.join(dest, 'Sample.pdf'), 'utf8'), payload);
        assert.deepEqual(ids, [resource, folder, child]);
      } else {
        assert.deepEqual(await client.downloadModule('71', dest), { id: '71', type: 'assign', ...fallbackResult });
        assert.deepEqual(ids, [resource, folder, ...(entry.childStatus ? [child] : []), 'assignment:71']);
      }
    });
  }

  await t.test('numeric CLI text and JSON report a retryable folder error', async t => {
    const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'vsuee-module-status-cli-'));
    t.after(() => fs.rm(tmp, { recursive: true, force: true }));
    const cliUrl = new URL('../bin/vsuee.mjs', import.meta.url).href;
    const clientUrl = new URL('../lib/moodle-client.mjs', import.meta.url).href;
    const commands = [
      ['file', ['file', '71']],
      ['download-mod', ['download', '--mod', '71']],
    ];
    const cases = commands.flatMap(([name, args]) => [
      [name + '-text', args, false],
      [name + '-json', args, true],
    ]);
    for (const [name, args, json] of cases) {
      const dest = path.join(tmp, name);
      const script = `
        import assert from 'node:assert/strict';
        import { MoodleClient } from ${JSON.stringify(clientUrl)};
        globalThis.fetch = () => { throw Error('Unexpected outgoing request'); };
        let calls = 0;
        MoodleClient.prototype.init = async function() { this.baseUrl = ${JSON.stringify(host)}; };
        MoodleClient.prototype.fetchWithAuth = async url => {
          assert.equal(url, [${JSON.stringify(resource)}, ${JSON.stringify(folder)}][calls++]);
          return new Response('', { status: calls === 1 ? 404 : 503 });
        };
        MoodleClient.prototype.downloadAssignmentAttachments = async () => { throw Error('Unexpected assignment lookup'); };
        process.on('exit', () => assert.equal(calls, 2));
        process.argv = [process.execPath, 'vsuee', ...${JSON.stringify([...args, '--dest', dest, ...(json ? ['--json'] : [])])}];
        await import(${JSON.stringify(cliUrl)});
      `;
      const env = { ...process.env, HOME: tmp, USERPROFILE: tmp };
      delete env.NODE_OPTIONS;
      delete env.NODE_TEST_CONTEXT;
      const r = spawnSync(process.execPath, ['--input-type=module', '--eval', script], { env, encoding: 'utf8', timeout: 10_000 });
      assert.ifError(r.error);
      assert.equal(r.status, 1);
      if (json) assert.equal(r.stdout, '');
      else assert.doesNotMatch(r.stdout, /Download completed/);
      const message = json ? JSON.parse(r.stderr).message : r.stderr;
      assert.match(message, /folder.*HTTP 503.*try again later/i);
      assert.doesNotMatch(message, /example\.invalid|HTTP 404/);
      await assert.rejects(fs.stat(dest), { code: 'ENOENT' });
    }
  });
});

test('MoodleClient downloadResource handles base64 data URIs without ENAMETOOLONG', async () => {
  const client = new MoodleClient();
  const tmpDir = path.join(os.tmpdir(), `test_data_uri_${Date.now()}`);
  await fs.mkdir(tmpDir, { recursive: true });

  try {
    // Generate a long dummy PNG payload (>300 bytes, base64 >400 chars)
    const pngHeader = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
    const dummyPng = Buffer.concat([pngHeader, Buffer.alloc(300, 42)]);
    const dataUri = `data:image/png;base64,${dummyPng.toString('base64')}`;

    const res = await client.downloadResource(dataUri, tmpDir, {
      isDir: true,
      defaultName: 'embedded_diagram',
    });

    assert.equal(res.skipped, false);
    assert.ok(res.savedPath.endsWith('.png'));
    assert.ok(path.basename(res.savedPath).startsWith('embedded_diagram'));
    const stat = await fs.stat(res.savedPath);
    assert.equal(stat.size, dummyPng.length);

    // Verify incremental skipping on re-download
    const resCached = await client.downloadResource(dataUri, tmpDir, {
      isDir: true,
      defaultName: 'embedded_diagram',
    });
    assert.equal(resCached.skipped, true);
  } finally {
    try { await fs.rm(tmpDir, { recursive: true, force: true }); } catch {}
  }
});

test('MoodleClient downloadResource appends extension from Content-Type if missing in URL', async () => {
  const client = new MoodleClient();
  const tmpDir = path.join(os.tmpdir(), `test_dl_${Date.now()}`);
  await fs.mkdir(tmpDir, { recursive: true });

  const origFetch = globalThis.fetch;
  try {
    globalThis.fetch = async () => ({
      ok: true,
      headers: new Headers({
        'content-type': 'image/png',
        'content-length': '12',
      }),
      body: new ReadableStream({
        start(controller) {
          controller.enqueue(Buffer.from('fake-png-data'));
          controller.close();
        },
      }),
    });

    const res = await client.downloadResource('https://elearning.vsu.edu.ph/pluginfile.php/123/image_without_ext', tmpDir, { isDir: true });
    assert.equal(res.skipped, false);
    assert.ok(res.savedPath.endsWith('.png'), `Saved path should end with .png: ${res.savedPath}`);
    assert.ok((await fs.stat(res.savedPath)).size > 0);
  } finally {
    globalThis.fetch = origFetch;
    try { await fs.rm(tmpDir, { recursive: true, force: true }); } catch {}
  }
});

test('MoodleClient downloadModule saves directly to specified file path without creating a directory', async () => {
  const client = new MoodleClient();
  const tmpFile = path.join(os.tmpdir(), `test_single_file_${Date.now()}.pdf`);

  const origFetch = globalThis.fetch;
  try {
    globalThis.fetch = async () => ({
      ok: true,
      headers: new Headers({
        'content-type': 'application/pdf',
        'content-length': '16',
      }),
      body: new ReadableStream({
        start(controller) {
          controller.enqueue(Buffer.from('fake-pdf-content'));
          controller.close();
        },
      }),
    });

    const res = await client.downloadModule(229320, tmpFile);
    assert.equal(res.savedPath, tmpFile);
    const stat = await fs.stat(tmpFile);
    assert.equal(stat.isFile(), true);
    assert.equal(stat.size, 16);
  } finally {
    globalThis.fetch = origFetch;
    try { await fs.unlink(tmpFile); } catch {}
  }
});

test('MoodleClient downloadModule supports shortcut targets like "assign 123" and "resource 456"', async () => {
  const client = new MoodleClient();

  // Mock downloadAssignmentAttachments
  client.downloadAssignmentAttachments = async (assignId) => ({
    id: assignId,
    type: 'assign',
    title: 'Assignment Test',
    files: [{ name: 'rubric.pdf' }],
  });

  // Mock downloadResource
  client.downloadResource = async (url) => ({
    savedPath: '/tmp/test.pdf',
    size: 100,
    skipped: false,
  });

  const assignRes = await client.downloadModule('assign 248286');
  assert.equal(assignRes.id, '248286');

  const resRes = await client.downloadModule('resource 229320');
  assert.equal(resRes.id, '229320');
  assert.equal(resRes.type, 'resource');
});

test('MoodleClient downloadCourseMaterials respects typeFilter, section, and includeAssignments', async () => {
  const client = new MoodleClient();
  const tmpDir = path.join(os.tmpdir(), `test_materials_${Date.now()}`);

  // Mock getCourseContents
  client.getCourseContents = async () => ({
    title: 'Test Course 101',
    sections: [
      {
        number: 1,
        name: 'Introduction',
        activities: [
          { id: 101, type: 'resource', name: 'Lecture 1 Slides.pptx', link: 'https://vsu/lec1.pptx', fileType: 'pptx' },
          { id: 102, type: 'resource', name: 'Syllabus.pdf', link: 'https://vsu/syllabus.pdf', fileType: 'pdf' },
          { id: 103, type: 'assign', name: 'Homework 1', link: 'https://vsu/assign1', fileType: null },
        ],
      },
      {
        number: 2,
        name: 'Advanced Topics',
        activities: [
          { id: 201, type: 'resource', name: 'Lecture 2 Slides.pptx', link: 'https://vsu/lec2.pptx', fileType: 'pptx' },
        ],
      },
    ],
  });

  // Mock downloadResource
  client.downloadResource = async (url, dest) => ({
    savedPath: dest,
    size: 1024,
    skipped: false,
  });

  // Mock downloadAssignmentAttachments
  client.downloadAssignmentAttachments = async (assignId, dest, options = {}) => {
    let files = [{ name: 'rubric.pdf', path: path.join(dest, 'rubric.pdf'), size: 512 }];
    if (options.typeFilter && options.typeFilter === 'pptx') {
      files = [];
    }
    return {
      id: assignId,
      title: 'Homework 1',
      destination: dest,
      downloadCount: files.length,
      skippedCount: 0,
      errors: [],
      files,
    };
  };

  // Filter for pdf only
  const pdfOnly = await client.downloadCourseMaterials(999, tmpDir, { typeFilter: 'pdf' });
  assert.equal(pdfOnly.downloadCount, 1);
  assert.equal(pdfOnly.items[0].module, 'Syllabus.pdf');

  // Filter for pptx using ppt alias
  const pptxOnly = await client.downloadCourseMaterials(999, tmpDir, { typeFilter: 'ppt' });
  assert.equal(pptxOnly.downloadCount, 2);

  // Filter by section
  const sec2Only = await client.downloadCourseMaterials(999, tmpDir, { section: 2 });
  assert.equal(sec2Only.downloadCount, 1);
  assert.equal(sec2Only.items[0].module, 'Lecture 2 Slides.pptx');

  // Include assignments
  const withAssign = await client.downloadCourseMaterials(999, tmpDir, { includeAssignments: true });
  assert.equal(withAssign.downloadCount, 4);
  assert.ok(withAssign.items.some(i => i.module.includes('Homework 1 (Attachment: rubric.pdf)')));
});

test('asyncPool strictly enforces bounded concurrency pool', async () => {
  const concurrency = 3;
  const items = Array.from({ length: 12 }, (_, i) => i);
  let maxActive = 0;
  let currentlyActive = 0;

  const results = await asyncPool(concurrency, items, async (item) => {
    currentlyActive++;
    if (currentlyActive > maxActive) {
      maxActive = currentlyActive;
    }
    await new Promise((resolve) => setTimeout(resolve, 20));
    currentlyActive--;
    return item * 2;
  });

  assert.ok(maxActive <= concurrency, `maxActive (${maxActive}) should not exceed concurrency (${concurrency})`);
  assert.equal(results.length, items.length);
  for (let i = 0; i < items.length; i++) {
    assert.equal(results[i].status, 'fulfilled');
    assert.equal(results[i].value, i * 2);
  }
});

test('asyncPool handles errors gracefully and fires onStart and onProgress', async () => {
  const items = ['a', 'b', 'fail', 'c'];
  const started = [];
  const progressed = [];

  const results = await asyncPool(
    2,
    items,
    async (item) => {
      if (item === 'fail') throw new Error('Boom');
      return item.toUpperCase();
    },
    {
      onStart: (ev) => started.push(ev.item),
      onProgress: (ev) => progressed.push({ item: ev.item, hasError: Boolean(ev.error) }),
    }
  );

  assert.equal(started.length, 4);
  assert.equal(progressed.length, 4);
  assert.equal(results[0].value, 'A');
  assert.equal(results[1].value, 'B');
  assert.equal(results[2].status, 'rejected');
  assert.match(results[2].reason.message, /Boom/);
  assert.equal(results[3].value, 'C');
});

test('RFC 5545 iCalendar date formatting, escaping, and line folding', () => {
  const d = new Date('2026-09-07T04:00:00.000Z');
  assert.equal(formatIcsDate(d), '20260907T040000Z');

  const rawText = 'Hello; world, how\nare you\\doing?';
  const escaped = escapeIcsText(rawText);
  assert.equal(escaped, 'Hello\\; world\\, how\\nare you\\\\doing?');

  const longLine = 'SUMMARY:This is an extremely long summary text that exceeds seventy-five octets and therefore must be properly folded with CRLF and space according to RFC 5545 standards.';
  const folded = foldIcsLine(longLine);
  assert.ok(folded.includes('\r\n '));
  const lines = folded.split('\r\n');
  assert.ok(lines[0].length <= 75);
  for (let i = 1; i < lines.length; i++) {
    assert.ok(lines[i].startsWith(' '));
  }
});

test('generateIcsCalendar produces valid RFC 5545 VCALENDAR and VEVENTs', () => {
  const events = [
    {
      id: 101,
      name: 'Midterm Exam Due',
      timestart: '2026-10-15T01:00:00.000Z',
      timeend: '2026-10-15T03:00:00.000Z',
      coursename: 'CSci 144 - Distributed Systems',
      description: 'Submit your solution repository link',
      actionurl: 'https://elearning.vsu.edu.ph/mod/assign/view.php?id=101',
    },
  ];

  const ics = generateIcsCalendar(events, { calendarName: 'VSU Deadlines' });
  assert.ok(ics.includes('BEGIN:VCALENDAR'));
  assert.ok(ics.includes('VERSION:2.0'));
  assert.ok(ics.includes('PRODID:-//VSUEE Moodle Client//EN'));
  assert.ok(ics.includes('X-WR-CALNAME:VSU Deadlines'));
  assert.ok(ics.includes('BEGIN:VEVENT'));
  assert.ok(ics.includes('UID:vsuee-101@elearning.vsu.edu.ph'));
  assert.ok(ics.includes('DTSTART:20261015T010000Z'));
  assert.ok(ics.includes('DTEND:20261015T030000Z'));
  assert.ok(ics.includes('SUMMARY:Midterm Exam Due'));
  assert.ok(ics.includes('CATEGORIES:CSci 144 - Distributed Systems'));
  assert.ok(ics.includes('END:VEVENT'));
  assert.ok(ics.includes('END:VCALENDAR'));
});

test('ProgressIndicator renders in TTY and computes progress accurately', () => {
  let output = '';
  const fakeStream = {
    write: (str) => { output += str; },
  };

  const indicator = new ProgressIndicator(10, {
    stream: fakeStream,
    quiet: false,
    json: false,
  });
  indicator.isTty = true;

  indicator.onStart({ item: { name: 'slide1.pptx' }, activeCount: 2 });
  indicator.onProgress({ completed: 5, item: { name: 'slide1.pptx' }, activeCount: 1, result: { skipped: false } });
  indicator.finish();

  assert.equal(indicator.completed, 5);
  assert.equal(indicator.successful, 1);
  assert.ok(output.includes('[') && output.includes(']'));
});

test('MoodleClient getAssignmentDetails parses rich submission details, submitted files, and rubrics', async () => {
  const client = new MoodleClient();
  const mockHtml = `
    <h2>Project Assignment: Microservices</h2>
    <div id="intro"><p>Build a gRPC microservice. Check attached rubric.</p></div>
    <div id="region-main">
      <a href="https://elearning.vsu.edu.ph/pluginfile.php/999/mod_assign/intro/Grading_Rubric.pdf">Grading_Rubric.pdf</a>
      <table class="generaltable">
        <tr><th scope="row">Submission status</th><td>Submitted for grading</td></tr>
        <tr><th scope="row">Grading status</th><td>Released</td></tr>
        <tr><th scope="row">Due date</th><td>Friday, 10 October 2026, 11:59 PM</td></tr>
        <tr><th scope="row">Time remaining</th><td>Assignment was submitted 2 days early</td></tr>
        <tr><th scope="row">File submissions</th>
          <td>
            <div class="fileuploadsubmission">
              <a href="https://elearning.vsu.edu.ph/pluginfile.php/888/assignsubmission_file/submission_files/123/microservice_v1.zip">microservice_v1.zip</a>
            </div>
            <div class="fileuploadsubmissiontime">8 October 2026, 3:45 PM</div>
          </td>
        </tr>
      </table>
      <div class="feedback">
        <table class="generaltable">
          <tr><th scope="row">Grade</th><td>95.00&nbsp;/&nbsp;100.00</td></tr>
          <tr><th scope="row">Graded on</th><td>Monday, 13 October 2026, 9:00 AM</td></tr>
          <tr><th scope="row">Graded by</th><td>Dr. John Doe</td></tr>
          <tr><th scope="row">Feedback files</th>
            <td><a href="https://elearning.vsu.edu.ph/pluginfile.php/777/assignfeedback_file/feedback_files/456/instructor_notes.pdf">instructor_notes.pdf</a></td>
          </tr>
        </table>
      </div>
      <div class="gradingform_rubric">
        <tr class="criterion">
          <td class="description">Architecture & Design</td>
          <td class="level checked"><span class="score">40</span><div class="definition">Clean separation of concerns</div></td>
          <td class="level"><span class="score">20</span><div class="definition">Monolithic or tightly coupled</div></td>
          <td class="remark">Excellent clean architecture</td>
        </tr>
      </div>
    </div>
  `;

  const origFetch = globalThis.fetch;
  try {
    globalThis.fetch = async () => ({
      ok: true,
      text: async () => mockHtml,
    });

    const details = await client.getAssignmentDetails(555);
    assert.equal(details.id, 555);
    assert.equal(details.title, 'Project Assignment: Microservices');
    assert.equal(details.isSubmitted, true);
    assert.equal(details.isGraded, true);
    assert.equal(details.isOverdue, false);
    assert.equal(details.grade, '95.00 / 100.00');
    assert.equal(details.gradedBy, 'Dr. John Doe');

    // Submitted files
    assert.equal(details.submittedFiles.length, 1);
    assert.equal(details.submittedFiles[0].name, 'microservice_v1.zip');
    assert.ok(details.submittedFiles[0].url.includes('forcedownload=1'));
    assert.equal(details.submittedFiles[0].uploadedAt, '8 October 2026, 3:45 PM');

    // Feedback files
    assert.equal(details.feedbackFiles.length, 1);
    assert.equal(details.feedbackFiles[0].name, 'instructor_notes.pdf');

    // Rubric attachments
    assert.equal(details.rubricAttachments.length, 1);
    assert.equal(details.rubricAttachments[0].name, 'Grading_Rubric.pdf');

    // Interactive rubric criteria
    assert.ok(details.rubric);
    assert.equal(details.rubric.criteria.length, 1);
    assert.equal(details.rubric.criteria[0].description, 'Architecture & Design');
    assert.equal(details.rubric.criteria[0].levels[0].score, '40');
    assert.equal(details.rubric.criteria[0].levels[0].checked, true);
    assert.equal(details.rubric.criteria[0].remark, 'Excellent clean architecture');
  } finally {
    globalThis.fetch = origFetch;
  }
});

test('MoodleClient downloadAssignmentRubrics downloads files and writes rubric_criteria.md', async () => {
  const client = new MoodleClient();
  const tmpDir = path.join(os.tmpdir(), `test_rubric_dl_${Date.now()}`);

  client.getAssignmentDetails = async () => ({
    id: 999,
    title: 'Lab 3 Rubric Test',
    url: 'https://vsu/assign/999',
    dueDate: 'Next Friday',
    status: 'Submitted',
    grade: '100 / 100',
    rubricAttachments: [
      { name: 'rubric.pdf', url: 'https://vsu/rubric.pdf' },
    ],
    attachments: [],
    rubric: {
      criteria: [
        {
          description: 'Code Quality',
          remark: 'Well documented',
          levels: [
            { score: '50', definition: 'Follows standards', checked: true },
            { score: '25', definition: 'Messy code', checked: false },
          ],
        },
      ],
    },
  });

  client.downloadResource = async (url, dest) => ({
    savedPath: path.join(dest, 'rubric.pdf'),
    size: 2048,
    skipped: false,
  });

  try {
    const res = await client.downloadAssignmentRubrics(999, tmpDir);
    assert.equal(res.assignmentId, 999);
    assert.equal(res.downloadedFiles.length, 1);
    assert.ok(res.rubricMarkdownPath);

    const mdContent = await fs.readFile(res.rubricMarkdownPath, 'utf8');
    assert.ok(mdContent.includes('# Rubric: Lab 3 Rubric Test'));
    assert.ok(mdContent.includes('Code Quality'));
    assert.ok(mdContent.includes('Well documented'));
  } finally {
    try { await fs.rm(tmpDir, { recursive: true, force: true }); } catch {}
  }
});

test('MoodleClient exportCalendarIcs creates valid .ics file with events', async () => {
  const client = new MoodleClient();
  const tmpFile = path.join(os.tmpdir(), `test_cal_${Date.now()}.ics`);

  client.getTimeline = async () => [
    {
      id: 777,
      name: 'Quiz 2 closes',
      activityname: 'Quiz 2',
      coursename: 'CSci 144',
      courseid: 1610,
      timestart: '2026-10-20T04:00:00.000Z',
      actionurl: 'https://vsu/quiz/777',
      overdue: false,
    },
  ];

  client.getAssignments = async () => [
    {
      id: 888,
      name: 'Final Project',
      coursename: 'CSci 144',
      duedate: '2026-10-30T15:59:00.000Z',
      submissionStatus: 'No submission',
      grade: '-',
      link: 'https://vsu/assign/888',
    },
  ];

  try {
    const res = await client.exportCalendarIcs(tmpFile);
    assert.equal(res.savedPath, tmpFile);
    assert.ok(res.eventCount >= 2);

    const content = await fs.readFile(tmpFile, 'utf8');
    assert.ok(content.includes('BEGIN:VCALENDAR'));
    assert.ok(content.includes('Quiz 2 closes'));
    assert.ok(content.includes('Final Project'));
    assert.ok(content.includes('END:VCALENDAR'));
  } finally {
    try { await fs.unlink(tmpFile); } catch {}
  }
});

function runVsueeCliFixture(home, setup, args) {
  const env = { HOME: home, USERPROFILE: home, TZ: 'UTC' };
  if (process.env.SystemRoot) env.SystemRoot = process.env.SystemRoot;
  const output = spawnSync(process.execPath, ['--input-type=module', '--eval', setup, '--', ...args], {
    cwd: fileURLToPath(new URL('..', import.meta.url)),
    encoding: 'utf8',
    env,
    timeout: 10000,
  });
  assert.ifError(output.error);
  return output;
}

for (const command of [['download', '--mod', '71'], ['file', '71']]) {
  test(`${command[0]} numeric download reports failed attachments without hiding saved or existing files`, async (t) => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'vsuee-download-result-'));
    t.after(() => fs.rm(dir, { recursive: true, force: true }));
    const failure = { error: 'https://fixture.invalid/token/DO_NOT_ECHO_73' };
    const saved = { name: 'Lesson.pdf', path: 'fictional/Lesson.pdf', skipped: false };
    const existing = { name: 'Notes.pdf', path: 'fictional/Notes.pdf', skipped: true };
    const run = (files, flags = [], type = 'assign') => {
      const result = {
        type, title: 'Fictional assignment', destination: 'fictional',
        files, errors: files.filter(file => Object.hasOwn(file, 'error')),
      };
      const setup = `
        import assert from 'node:assert/strict';
        import { MoodleClient } from './lib/moodle-client.mjs';
        const forbid = () => { throw Error('Unexpected network or auth'); };
        globalThis.fetch = forbid;
        MoodleClient.prototype.init = async () => {};
        MoodleClient.prototype.ensureAuthenticated = forbid;
        MoodleClient.prototype.fetchWithAuth = forbid;
        MoodleClient.prototype.downloadModule = async id => {
          assert.equal(id, '71');
          return ${JSON.stringify(result)};
        };
        process.argv = [process.execPath, 'bin/vsuee.mjs', ${JSON.stringify(command).slice(1, -1)}, ...process.argv.slice(1)];
        await import('./bin/vsuee.mjs');
      `;
      const output = runVsueeCliFixture(dir, setup, flags);
      assert.equal(output.status, 0, output.stderr);
      assert.equal(output.stderr, '');
      return { output, result };
    };

    const all = run([failure]).output.stdout;
    assert.match(all, /Download failed: Fictional assignment/);
    assert.match(all, /Failed:\s+1 attachment\(s\)/);
    assert.doesNotMatch(all, /Download completed|Saved to/);

    const mixed = run([saved, failure, existing]).output.stdout;
    assert.match(mixed, /Download incomplete: Fictional assignment/);
    assert.match(mixed, /Downloaded:\s+1 file\(s\)/);
    assert.match(mixed, /Existing:\s+1 file\(s\)/);
    assert.match(mixed, /Failed:\s+1 attachment\(s\)/);
    assert.match(mixed, /Lesson\.pdf \(fictional\/Lesson\.pdf\)/);
    assert.match(mixed, /Notes\.pdf \(fictional\/Notes\.pdf\) \[existing\]/);

    const skip = run([existing]).output.stdout;
    assert.match(skip, /Download completed: Fictional assignment/);
    assert.match(skip, /Existing:\s+1 file\(s\)/);
    assert.doesNotMatch(skip, /Failed:/);
    for (const text of [all, mixed, skip]) {
      assert.doesNotMatch(text, /undefined \(undefined\)|DO_NOT_ECHO_73|fixture\.invalid/);
    }

    const folder = run([saved], [], 'folder').output.stdout;
    assert.match(folder, /Download completed: Fictional assignment/);
    assert.match(folder, /Saved to:\s+fictional/);
    assert.doesNotMatch(folder, /Failed:|Existing:/);

    const { output, result } = run([saved, failure], ['--json']);
    assert.deepEqual(JSON.parse(output.stdout), result);
  });
}

test('explicit assignment downloads report attachment outcomes without changing JSON', async (t) => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'vsuee-explicit-result-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const url = 'https://fixture.invalid/mod/assign/view.php?id=71';
  const failure = { error: 'DO_NOT_ECHO_75' };
  const saved = { name: 'Lesson.pdf', path: 'fictional/Lesson.pdf', skipped: false };
  const existing = { name: 'Notes.pdf', path: 'fictional/Notes.pdf', skipped: true };
  function run(command, files, { json = false, resource = false } = {}) {
    const result = {
      id: '71', title: 'Fictional assignment', destination: 'fictional',
      files,
      errors: files.filter(file => Object.hasOwn(file, 'error')),
      skippedCount: files.filter(file => file.skipped).length,
      downloadCount: files.filter(file => !Object.hasOwn(file, 'error') && !file.skipped).length,
    };
    const setup = [
      "import assert from 'node:assert/strict';",
      "import { MoodleClient } from './lib/moodle-client.mjs';",
      "const forbid = () => { assert.fail('Unexpected network or auth'); };",
      "globalThis.fetch = forbid;",
      "MoodleClient.prototype.init = async () => {};",
      "MoodleClient.prototype.ensureAuthenticated = forbid;",
      "MoodleClient.prototype.fetchWithAuth = forbid;",
      "MoodleClient.prototype.downloadAssignmentAttachments = " + (resource
        ? 'forbid'
        : "async id => { assert.equal(id, '71'); return " + JSON.stringify(result) + "; }") + ";",
      "MoodleClient.prototype.downloadResource = " + (resource
        ? "async () => ({ name: 'Fixture file', savedPath: 'fictional/Fixture.pdf' })"
        : "forbid") + ";",
      "process.argv = [process.execPath, 'bin/vsuee.mjs', ..." + JSON.stringify(command) + "];",
      "await import('./bin/vsuee.mjs');",
    ].join('\n');
    const output = runVsueeCliFixture(dir, setup, []);
    assert.equal(output.status, 0, output.stderr);
    assert.equal(output.stderr, '');
    if (!json) assert.doesNotMatch(output.stdout, /undefined \(undefined\)|DO_NOT_ECHO_75/);
    return { stdout: output.stdout, result };
  }
  for (const command of [['file', 'assign', '71'], ['file', url], ['download', '--mod', url]]) {
    const failed = run(command, [failure]).stdout;
    assert.match(failed, /Download failed: Fictional assignment/);
    assert.match(failed, /Failed:\s+1 attachment\(s\)/);
    assert.doesNotMatch(failed, /Download completed|Saved to:/);

    const mixed = run(command, [saved, existing, failure]).stdout;
    assert.match(mixed, /Download incomplete: Fictional assignment/);
    assert.match(mixed, /Downloaded:\s+1 file\(s\)/);
    assert.match(mixed, /Existing:\s+1 file\(s\)/);
    assert.match(mixed, /Failed:\s+1 attachment\(s\)/);
    assert.match(mixed, /Lesson\.pdf \(fictional\/Lesson\.pdf\)/);
    assert.match(mixed, /Notes\.pdf \(fictional\/Notes\.pdf\) \[existing\]/);

    const skipped = run(command, [existing]).stdout;
    assert.match(skipped, /Download completed: Fictional assignment/);
    assert.match(skipped, /Downloaded:\s+0 file\(s\)/);
    assert.match(skipped, /Existing:\s+1 file\(s\)/);
    assert.doesNotMatch(skipped, /Failed:/);
  }

  const empty = run(['download', '--mod', 'assign 71', '--type', 'pdf'], []).stdout;
  assert.match(empty, /No matching attachments: Fictional assignment/);
  assert.match(empty, /Downloaded:\s+0 file\(s\)/);
  assert.doesNotMatch(empty, /Download completed|Saved to:|Failed:/);

  const wire = run(['file', url, '--json'], [failure], { json: true });
  assert.deepEqual(JSON.parse(wire.stdout), wire.result);
  for (const command of [['file', 'folder', '71'], ['file', 'https://fixture.invalid/report.pdf']]) {
    assert.match(run(command, [], { resource: true }).stdout, /Download completed: Fixture file/);
  }
});

test('assignments --pending keeps drafts and unsubmitted work visible', async (t) => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'vsuee-pending-cli-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const fixtures = [
    ['Draft outline', 'Draft (not submitted)'],
    ['Open report', 'Not submitted yet'],
    ['Practice set', 'No attempt'],
    ['Reading notes', 'No submission'],
    ['Revision', 'Reopened'],
    ['Turned in', 'Submitted for grading'],
    ['Scored work', 'Graded'],
  ];
  const getSetup = (withSection) => {
    const rows = fixtures.map(([name, status], index) =>
      `<tr>${withSection ? '<td>Week 1</td>' : ''}<td><a href="/mod/assign/view.php?id=${100 + index}">${name}</a></td>` +
      `<td>No due date</td><td>${status}</td><td>${status === 'Reopened' ? '87' : '-'}</td></tr>`
    ).join('');
    return `
    import assert from 'node:assert/strict';
    import { MoodleClient } from './lib/moodle-client.mjs';
    globalThis.fetch = () => { throw new Error('Unexpected external fetch'); };
    MoodleClient.prototype.fetchWithAuth = async function (url) {
      assert.equal(new URL(url).pathname, '/mod/assign/index.php');
      assert.equal(new URL(url).searchParams.get('id'), '7');
      return { ok: true, text: async () => ${JSON.stringify(`<table>${rows}</table>`)} };
    };
    if (process.argv.includes('--snapshot-compat')) {
      const assignments = await new MoodleClient().getAssignments('7', { strict: true });
      console.log(JSON.stringify(assignments));
    } else {
      process.argv = [process.execPath, 'bin/vsuee.mjs', 'assignments', '--course', '7', ...process.argv.slice(1)];
      await import('./bin/vsuee.mjs');
    }
    `;
  };
  const run = (setup, flags) => {
    const out = runVsueeCliFixture(dir, setup, flags);
    assert.equal(out.status, 0, out.stderr);
    assert.equal(out.stderr, '');
    return out.stdout;
  };

  for (const withSection of [true, false]) {
    const setup = getSetup(withSection);
    const all = JSON.parse(run(setup, ['--json']));
    assert.deepEqual(all.map(a => [a.name, a.submissionStatus]), fixtures);
    assert.ok(all.every(a => a.topic === (withSection ? 'Week 1' : '') && a.duedate === 'No due date'));
    const pending = JSON.parse(run(setup, ['--pending', '--json']));
    assert.deepEqual(pending.map(a => [a.name, a.submissionStatus]), fixtures.slice(0, 5));
    assert.equal(pending.find(a => a.name === 'Revision').grade, '87');
    const text = run(setup, ['--pending']);
    assert.match(text, /Assignments \(5 pending\)/);
    for (const [name] of fixtures.slice(0, 5)) assert.ok(text.includes(name), name);
    for (const [name] of fixtures.slice(5)) assert.ok(!text.includes(name), name);
  }

  // Keep the old snapshot caller's fields until existing snapshots can be migrated.
  const unchanged = JSON.parse(run(getSetup(false), ['--snapshot-compat']));
  assert.deepEqual(unchanged.map(a => [a.name, a.duedate, a.submissionStatus, a.grade]),
    fixtures.map(([name, status]) => [name, status, status === 'Reopened' ? '87' : '-', 'No grade']));
});

test('calendar text distinguishes unfinished and graded assignments without changing JSON', async (t) => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'vsuee-calendar-status-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const fixtures = [
    ['Draft outline', 'Draft (not submitted)', 'PENDING'],
    ['Open report', 'Not submitted yet', 'PENDING'],
    ['Turned in', 'Submitted for grading', 'SUBMITTED'],
    ['Scored work', 'Graded', 'SUBMITTED'],
    ['Revision', 'Reopened', 'PENDING'],
  ];
  const rows = fixtures.map(([name, status], index) =>
    `<tr><td>Week 1</td><td><a href="/mod/assign/view.php?id=${100 + index}">${name}</a></td>` +
    `<td>Monday, 1 June 2026, 12:00 PM</td><td>${status}</td><td>${status === 'Reopened' ? '87' : '-'}</td></tr>`
  ).join('');
  const setup = `
    import assert from 'node:assert/strict';
    import { MoodleClient } from './lib/moodle-client.mjs';
    const forbid = () => {
      process.stderr.write('Unexpected network or auth');
      throw new Error('Unexpected network or auth');
    };
    globalThis.fetch = forbid;
    MoodleClient.prototype.init = async () => {};
    MoodleClient.prototype.ensureAuthenticated = forbid;
    MoodleClient.prototype.getTimeline = async () => [];
    MoodleClient.prototype.fetchWithAuth = async (url) => {
      const request = new URL(url);
      assert.equal(request.pathname, '/mod/assign/index.php');
      assert.equal(request.searchParams.get('id'), '7');
      return { ok: true, text: async () => ${JSON.stringify(`<table>${rows}</table>`)} };
    };
    process.argv = [process.execPath, 'bin/vsuee.mjs', 'calendar', '--course', '7', ...process.argv.slice(1)];
    await import('./bin/vsuee.mjs');
  `;
  const run = (flags) => {
    const result = runVsueeCliFixture(dir, setup, flags);
    assert.equal(result.status, 0, result.stderr);
    assert.equal(result.stderr, '');
    return result.stdout;
  };

  const badges = run([]).split('\n').filter(line => line.startsWith('• ['));
  assert.deepEqual(badges, fixtures.map(([name, , badge], index) =>
    `• [${badge}] ${name} (ID: ${100 + index})`
  ));
  const json = JSON.parse(run(['--json']));
  assert.deepEqual(json.timeline, []);
  assert.deepEqual(json.assignments.map(a => [a.name, a.submissionStatus]),
    fixtures.map(([name, status]) => [name, status]));
});

test('calendar CLI export writes one JSON document and retains human progress', async (t) => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'vsuee-calendar-cli-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const setup = `
    import { MoodleClient } from './lib/moodle-client.mjs';
    globalThis.fetch = () => {
      process.stderr.write('Unexpected external fetch');
      throw new Error('Unexpected external fetch');
    };
    MoodleClient.prototype.getTimeline = async () => [{
      id: 7, name: 'Calendar fixture', timestart: '2026-06-01T03:00:00Z',
    }];
    process.argv = [process.execPath, 'bin/vsuee.mjs', 'calendar',
      '--no-assignments', '--export', ...process.argv.slice(1)];
    await import('./bin/vsuee.mjs');
  `;
  function runCalendar(filename, flags) {
    return runVsueeCliFixture(dir, setup, [filename, ...flags]);
  }
  function exportCalendar(filename, flags) {
    const output = runCalendar(filename, flags);
    assert.equal(output.status, 0, output.stderr);
    assert.equal(output.stderr, '');
    return output.stdout;
  }

  const filename = path.join(dir, 'machine calendar.ics');
  const stdout = exportCalendar(filename, ['--json']);
  const file = await fs.readFile(filename);
  assert.match(file.toString('utf8'), /SUMMARY:Calendar fixture/);
  assert.deepEqual(JSON.parse(stdout), {
    savedPath: filename, eventCount: 1, bytes: file.length, fetchedFromMoodle: false,
  });

  const humanFile = path.join(dir, 'human calendar.ics');
  assert.match(exportCalendar(humanFile, []), /Exporting calendar schedule/);
  assert.match(await fs.readFile(humanFile, 'utf8'), /SUMMARY:Calendar fixture/);

  const failure = runCalendar(dir, ['--json']);
  assert.equal(failure.status, 1);
  assert.equal(failure.stdout, '');
  const error = JSON.parse(failure.stderr);
  assert.equal(error.error, true);
  assert.ok(error.message);
});

test('media CLI commands keep stdout machine readable in JSON mode', async (t) => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'vsuee-media-cli-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const setup = `
    import fs from 'node:fs/promises';
    import path from 'node:path';
    import { MoodleClient } from './lib/moodle-client.mjs';
    import { BrowserRunner } from './lib/browser-runner.mjs';
    globalThis.fetch = () => {
      process.stderr.write('Unexpected external fetch');
      throw new Error('Unexpected external fetch');
    };
    async function record(action, target, destination, isDirectory = false) {
      const savedPath = isDirectory ? path.join(destination, 'fixture.media') : destination;
      const payload = action + ':' + target;
      await fs.mkdir(path.dirname(savedPath), { recursive: true });
      await fs.writeFile(savedPath, payload);
      return {
        action, target, savedPath, destination, outputPath: savedPath,
        name: 'Media fixture', title: 'Media fixture', course: 'Media fixture',
        size: Buffer.byteLength(payload), downloadCount: 1, totalFound: 1,
        downloaded: 1, skipped: 0, errors: [], images: [],
      };
    }
    MoodleClient.prototype.downloadModule = (target, dest) => record('module', target, dest);
    MoodleClient.prototype.downloadCourseMaterials = (target, dest) => record('course', target, dest, true);
    MoodleClient.prototype.downloadImagesFromTarget = (target, dest) => record('images', target, dest, true);
    BrowserRunner.prototype.captureScreenshot = (target, out) => record('screenshot', target, out);
    process.argv = [process.execPath, 'bin/vsuee.mjs', ...process.argv.slice(1)];
    await import('./bin/vsuee.mjs');
  `;
  const cases = [
    ['file', ['file', '11'], 'module', '11', '--dest', false, /Downloading file\/module/],
    ['module download', ['download', '--mod', '12'], 'module', '12', '--dest', false, /Downloading module/],
    ['course download', ['download', '13'], 'course', '13', '--dest', true, /Fetching course materials/],
    ['images', ['images', 'page', '14'], 'images', 'page 14', '--dest', true, /Extracting content images/],
    ['screenshot', ['screenshot', 'course', '15'], 'screenshot', 'course 15', '--out', false, /Capturing screenshot/],
  ];
  for (const [name, args, action, target, option, isDirectory, progress] of cases) {
    await t.test(name, async () => {
      const destination = path.join(dir, name + ' JSON fixture');
      const parsed = runVsueeCliFixture(dir, setup, [...args, option, destination, '--json']);
      assert.equal(parsed.status, 0, parsed.stderr);
      assert.equal(parsed.stderr, '');
      const savedPath = isDirectory ? path.join(destination, 'fixture.media') : destination;
      const result = JSON.parse(parsed.stdout);
      assert.equal(result.action, action);
      assert.equal(result.target, target);
      assert.equal(result.savedPath, savedPath);
      assert.equal(await fs.readFile(savedPath, 'utf8'), action + ':' + target);

      const humanDest = path.join(dir, name + ' human fixture');
      const human = runVsueeCliFixture(dir, setup, [...args, option, humanDest]);
      assert.equal(human.status, 0, human.stderr);
      assert.equal(human.stderr, '');
      assert.match(human.stdout, progress);
    });
  }
});

test('exportCalendarIcs does not turn unreadable assignment dates into current deadlines', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'vsuee-invalid-deadline-'));
  const client = new MoodleClient();
  client.getTimeline = async () => [];
  client.getAssignments = async () => [
    { id: 1, name: 'Unreadable deadline', duedate: 'synthetic unreadable date' },
    { id: 2, name: 'Unreadable duplicate', duedate: 'synthetic unreadable date' },
    { id: 2, name: 'Valid deadline', duedate: '2026-12-12T12:00:00+08:00' },
  ];

  try {
    const { savedPath, eventCount } = await client.exportCalendarIcs(path.join(dir, 'deadlines.ics'));
    const content = await fs.readFile(savedPath, 'utf8');
    assert.equal(eventCount, 1);
    assert.doesNotMatch(content, /Unreadable deadline|Unreadable duplicate/);
    assert.match(content, /DTSTART:20261212T040000Z\r?\n/);
    assert.match(content, /SUMMARY:Valid deadline Due\r?\n/);
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test('exportCalendarIcs prefers a confirmed timeline assignment due instant, not other event types', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'vsuee-timeline-due-'));
  const client = new MoodleClient();
  const epoch = Date.parse('2026-12-12T04:00:00Z') / 1000;
  const event = (id, instance, course, eventtype = 'due', timestart = epoch) => ({
    id, name: `Timeline ${id}`, instance, eventtype, timestart,
    modulename: 'assign', course: { id: course },
  });
  client.callAjax = async () => ({ events: [
    event(101, 1, 5), event(102, 2, 5, 'gradingdue'), event(103, 3, 6),
    event(104, 4, 5), event(105, 4, 5, 'due', epoch + 3600),
  ] });
  client.getAssignments = async () => [1, 2, 3, 4].map(id => ({
    id, courseid: 5, name: `Assignment ${id}`, duedate: '2026-12-12T15:00:00Z',
  }));

  try {
    const { savedPath, eventCount } = await client.exportCalendarIcs(path.join(dir, 'deadlines.ics'));
    const content = await fs.readFile(savedPath, 'utf8');
    assert.equal(eventCount, 8);
    assert.match(content, /UID:vsuee-timeline-101@elearning\.vsu\.edu\.ph\r?\nDTSTAMP:[^\r\n]+\r?\nDTSTART:20261212T040000Z/);
    assert.doesNotMatch(content, /SUMMARY:Assignment 1 Due/);
    for (const id of [2, 3, 4]) assert.match(content, new RegExp(`SUMMARY:Assignment ${id} Due`));
    const [{ assignmentDueModuleId }] = await client.getTimeline();
    assert.equal(assignmentDueModuleId, undefined);
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test('exportCalendarIcs confirms a native deadline only when its emitted UTC start matches', async (t) => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'vsuee-native-due-'));
  const epoch = Date.parse('2026-12-12T04:00:00Z') / 1000;
  try {
    for (const [label, start, expectedCount] of [
      ['exact UTC', '20261212T040000Z', 1],
      ['different UTC', '20261212T050000Z', 2],
      ['floating', '20261212T040000', 2],
    ]) {
      await t.test(label, async () => {
        const client = new MoodleClient();
        client.sesskey = 'synthetic-fixture';
        client.fetchWithAuth = async () => ({ ok: true, text: async () => [
          'BEGIN:VCALENDAR', 'BEGIN:VEVENT', 'UID:101@example.invalid',
          `DTSTART:${start}`, 'DTEND:20261212T060000Z', 'SUMMARY:Native deadline',
          'END:VEVENT', 'END:VCALENDAR',
        ].join('\r\n') });
        client.callAjax = async () => ({ events: [
          { id: 101, name: 'Timeline deadline', instance: 1, eventtype: 'due',
            timestart: epoch, modulename: 'assign', course: { id: 5 } },
        ] });
        client.getAssignments = async () => [
          { id: 1, courseid: 5, name: 'Fallback deadline', duedate: '2026-12-12T15:00:00Z' },
        ];
        const { savedPath, eventCount } = await client.exportCalendarIcs(path.join(dir, label + '.ics'));
        const content = await fs.readFile(savedPath, 'utf8');
        assert.equal(eventCount, expectedCount);
        assert.match(content, /SUMMARY:Native deadline/);
        assert.equal(content.includes('SUMMARY:Fallback deadline Due'), expectedCount === 2);
      });
    }
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test('foldIcsLine strictly respects RFC 5545 75-octet limit with UTF-8 multi-byte characters', () => {
  const lineWithUnicode = 'DESCRIPTION:Malugod na pagbati! Ito ay pagsusulit ukol sa mga aralin: 📝 Distributed Systems — Architecture & Synchronization (2026). Pakisuyong magpasa bago matapos ang takdang araw!';
  const folded = foldIcsLine(lineWithUnicode);
  assert.ok(folded.includes('\r\n '));
  const lines = folded.split('\r\n');
  for (let i = 0; i < lines.length; i++) {
    const byteLen = Buffer.byteLength(lines[i], 'utf8');
    assert.ok(byteLen <= 75, `Line ${i} byte length (${byteLen}) should be <= 75 octets`);
    if (i > 0) {
      assert.ok(lines[i].startsWith(' '), `Continuation line ${i} must start with linear white-space`);
    }
  }
  // Ensure un-folding recovers the original string without character corruption
  const unfolded = lines[0] + lines.slice(1).map(l => l.slice(1)).join('');
  assert.equal(unfolded, lineWithUnicode);
});

test('foldIcsLine round-trips UTF-8 at first and continuation boundaries', () => {
  // Enumerate byte-boundary positions using characters of every UTF-8 width,
  // plus a combining sequence and literal whitespace in the content.
  for (const token of ['a', 'é', '漢', '📝', 'e\u0301', ' \t']) {
    for (let offset = -4; offset <= 4; offset++) {
      for (const boundary of [75, 149, 223]) {
        const prefix = 'DESCRIPTION:';
        const before = prefix + 'x'.repeat(boundary + offset - prefix.length);
        for (const tail of ['', ' \tá日🌐'.repeat(12)]) {
          const line = before + token + tail;
          const label = `${JSON.stringify(token)}, offset ${offset}, boundary ${boundary}, tail ${!!tail}`;
          const folded = foldIcsLine(line);
          const physical = folded.split('\r\n');

          if (Buffer.byteLength(line, 'utf8') <= 75) assert.equal(folded, line, label);
          for (const [index, part] of physical.entries()) {
            const bytes = Buffer.from(part, 'utf8');
            assert.ok(bytes.length <= 75, label);
            assert.equal(bytes.toString('utf8'), part, label);
            if (index > 0) assert.match(part, /^[ \t]./u, label);
          }
          assert.equal(folded.replace(/\r\n[ \t]/g, ''), line, label);
        }
      }
    }
  }
});

test('formatIcsDate handles unix timestamps in seconds, 10-digit strings, and RFC 5545 strings', () => {
  // 1788753600 seconds = 2026-09-07T04:00:00.000Z
  assert.equal(formatIcsDate(1788753600), '20260907T040000Z');
  assert.equal(formatIcsDate('1788753600'), '20260907T040000Z');
  assert.equal(formatIcsDate('20260907T040000Z'), '20260907T040000Z');
  assert.equal(formatIcsDate('20260907T040000'), '20260907T040000Z');
  assert.equal(formatIcsDate(new Date('2026-09-07T04:00:00.000Z')), '20260907T040000Z');
});

test('generateIcsCalendar includes RFC 5545 VALARM reminders and action URLs', () => {
  const events = [
    {
      id: 999,
      name: 'Project Submission',
      timestart: '2026-11-20T15:00:00.000Z',
      actionurl: 'https://elearning.vsu.edu.ph/mod/assign/view.php?id=999',
      coursename: 'CS 200a - Internship/OJT',
    },
  ];

  const ics = generateIcsCalendar(events);
  assert.ok(ics.includes('BEGIN:VALARM'));
  assert.ok(ics.includes('TRIGGER:-PT24H'));
  assert.ok(ics.includes('TRIGGER:-PT2H'));
  assert.ok(ics.includes('ACTION:DISPLAY'));
  assert.ok(ics.includes('URL:https://elearning.vsu.edu.ph/mod/assign/view.php?id=999'));
  assert.ok(ics.includes('LOCATION:CS 200a - Internship/OJT'));
});

test('generateIcsCalendar derives the default end from each supported start representation', async (t) => {
  const starts = [
    ['Date object', new Date('2026-09-07T04:00:00.000Z')],
    ['ISO string', '2026-09-07T04:00:00.000Z'],
    ['offset ISO string', '2026-09-07T12:00:00+08:00'],
    ['Unix seconds', 1788753600],
    ['Unix seconds string', '1788753600'],
    ['Unix milliseconds', 1788753600000],
    ['compact UTC string', '20260907T040000Z'],
    ['compact string without Z', '20260907T040000'],
    ['padded compact string', ' 20260907T040000Z '],
  ];

  for (const [label, start] of starts) {
    for (const field of ['dtstart', 'timestart']) {
      await t.test(`${label} via ${field}`, () => {
        const ics = generateIcsCalendar([{ id: 1, [field]: start }]);
        assert.ok(ics.includes('DTSTART:20260907T040000Z\r\n'));
        assert.ok(ics.includes('DTEND:20260907T050000Z\r\n'));
      });
    }
  }
});

test('generateIcsCalendar keeps default ends one hour after starts across UTC date boundaries', () => {
  for (const [start, end] of [
    ['20261231T233000Z', '20270101T003000Z'],
    ['20280228T233000Z', '20280229T003000Z'],
    ['20280229T233000Z', '20280301T003000Z'],
  ]) {
    const ics = generateIcsCalendar([{ id: 1, dtstart: start }]);
    assert.ok(ics.includes(`DTEND:${end}\r\n`));
  }
});

test('generateIcsCalendar preserves explicit end values and field precedence', () => {
  const ics = generateIcsCalendar([{
    id: 1,
    dtstart: '20260907T040000Z',
    timestart: '20260908T040000Z',
    dtend: '20260907T043000Z',
    timeend: '20260907T060000Z',
  }]);
  assert.ok(ics.includes('DTSTART:20260907T040000Z\r\n'));
  assert.ok(ics.includes('DTEND:20260907T043000Z\r\n'));

  const timeEnd = generateIcsCalendar([{
    id: 2,
    timestart: 1788753600,
    timeend: 1788760800,
  }]);
  assert.ok(timeEnd.includes('DTEND:20260907T060000Z\r\n'));
});

test('getAssignmentDetails extracts Moodle 4+ activity-dates, full main attachments, and cleaned comments', async () => {
  const client = new MoodleClient();
  const mockMoodle4Html = `
    <h2>Capstone Research Manuscript</h2>
    <div id="region-main" role="main">
      <div class="activity-information">
        <div data-region="activity-dates">
          <div><strong>Opened:</strong> Monday, 1 September 2026, 8:00 AM</div>
          <div><strong>Due:</strong> Monday, 15 September 2026, 11:59 PM</div>
        </div>
      </div>
      <div id="intro" class="box generalbox">
        <div class="no-overflow">
          <p>Please review the manuscript guidelines.</p>
        </div>
      </div>
      <div class="attachments">
        <a href="https://elearning.vsu.edu.ph/pluginfile.php/555/mod_assign/intro/Manuscript_Guidelines_2026.pdf">Manuscript_Guidelines_2026.pdf</a>
        <a href="https://elearning.vsu.edu.ph/pluginfile.php/555/mod_assign/intro/Grading_Rubric_Scoring.docx">Grading_Rubric_Scoring.docx</a>
      </div>
      <table class="generaltable">
        <tr><th>Attempt number</th><td>This is attempt 1.</td></tr>
        <tr><th>Submission status</th><td>Submitted for grading</td></tr>
        <tr><th>Grading status</th><td>Not graded</td></tr>
        <tr><th>Time remaining</th><td>Assignment was submitted 3 days early</td></tr>
        <tr><th>Submission comments</th><td>___picture___ ___name___ - ___time___ ___content___ Show comments Comments (2) Save comment | Cancel</td></tr>
      </table>
    </div>
  `;

  const origFetch = globalThis.fetch;
  try {
    globalThis.fetch = async () => ({
      ok: true,
      text: async () => mockMoodle4Html,
    });

    const details = await client.getAssignmentDetails(777);
    assert.equal(details.id, 777);
    assert.equal(details.title, 'Capstone Research Manuscript');
    assert.equal(details.dueDate, 'Monday, 15 September 2026, 11:59 PM');
    assert.equal(details.openedDate, 'Monday, 1 September 2026, 8:00 AM');
    assert.equal(details.isSubmitted, true);
    assert.equal(details.isOverdue, false);

    // Comments cleaned properly
    assert.ok(details.submissionComments.includes('2 comment(s)'));
    assert.ok(!details.submissionComments.includes('___picture___'));

    // Attachments parsed across full main content area
    assert.equal(details.attachments.length, 2);
    assert.ok(details.attachments.some(a => a.name === 'Manuscript_Guidelines_2026.pdf'));
    assert.ok(details.attachments.some(a => a.name === 'Grading_Rubric_Scoring.docx'));
    assert.equal(details.rubricAttachments.length, 2);
    assert.ok(details.rubricAttachments.some(a => a.name === 'Grading_Rubric_Scoring.docx'));
    assert.ok(details.rubricAttachments.some(a => a.name === 'Manuscript_Guidelines_2026.pdf'));
  } finally {
    globalThis.fetch = origFetch;
  }
});

test('exportCalendarIcs merges native Moodle export with course assignment deadlines', async () => {
  const client = new MoodleClient();
  client.sesskey = 'dummy_sesskey';
  const tmpFile = path.join(os.tmpdir(), `test_merge_cal_${Date.now()}.ics`);

  const mockMoodleExport = `BEGIN:VCALENDAR
VERSION:2.0
BEGIN:VEVENT
UID:1001@elearning.vsu.edu.ph
SUMMARY:Quiz 1 closes
DTSTART:20260910T120000Z
DTEND:20260910T130000Z
CATEGORIES:CSci 193
END:VEVENT
END:VCALENDAR`;

  const origFetch = globalThis.fetch;
  try {
    globalThis.fetch = async (url) => {
      if (String(url).includes('/calendar/export.php')) {
        return {
          ok: true,
          text: async () => mockMoodleExport,
        };
      }
      return { ok: false };
    };

    client.getTimeline = async () => [];
    client.getAssignments = async () => [
      {
        id: 2002,
        name: 'Sprint 1 Backlog Submission',
        coursename: 'CSci 144',
        duedate: 'Friday, 18 September 2026, 5:00 PM',
        submissionStatus: 'No submission',
        grade: '-',
        link: 'https://elearning.vsu.edu.ph/mod/assign/view.php?id=2002',
      },
    ];

    const res = await client.exportCalendarIcs(tmpFile);
    assert.equal(res.fetchedFromMoodle, true);
    assert.equal(res.eventCount, 2, 'Should merge 1 Moodle export event + 1 assignment deadline');

    const content = await fs.readFile(tmpFile, 'utf8');
    assert.ok(content.includes('Quiz 1 closes'), 'Must contain Moodle export quiz');
    assert.ok(content.includes('Sprint 1 Backlog Submission Due'), 'Must contain assignment deadline');
    assert.ok(content.includes('BEGIN:VALARM'), 'Must include reminder alarms');
  } finally {
    globalThis.fetch = origFetch;
    try { await fs.unlink(tmpFile); } catch {}
  }
});

test('formatIcsDate robustly resolves date strings without explicit 4-digit years to current year', () => {
  const currentYear = new Date().getFullYear();
  const dateWithoutYear = 'Monday, 7 September, 12:00 PM';
  const icsDate = formatIcsDate(dateWithoutYear);
  assert.ok(icsDate.startsWith(String(currentYear)), `Date ${icsDate} should start with current year ${currentYear}`);
  assert.ok(icsDate.includes('0907T'), `Date ${icsDate} should contain month and day (0907)`);

  const dateWithoutYear2 = '7 September, 12:00 PM';
  const icsDate2 = formatIcsDate(dateWithoutYear2);
  assert.ok(icsDate2.startsWith(String(currentYear)), `Date ${icsDate2} should start with current year ${currentYear}`);
});

test('getAssignmentDetails extracts online text submissions and teacher feedback comments', async () => {
  const client = new MoodleClient();
  const mockHtml = `
    <h2>Online Pitch Video</h2>
    <div id="region-main">
      <div id="intro"><p>Upload link to your YouTube video.</p></div>
      <table class="generaltable">
        <tr><th>Submission status</th><td>Submitted for grading</td></tr>
        <tr><th>Grading status</th><td>Graded</td></tr>
        <tr><th>Due date</th><td>Friday, 8 May 2026, 5:00 PM</td></tr>
        <tr>
          <th>Online text</th>
          <td>
            <div class="box py-3 plugincontentsummary">
              <div class="no-overflow"><p>https://youtube.com/shorts/sample123<br /></p></div>
            </div>
          </td>
        </tr>
        <tr>
          <th>Feedback comments</th>
          <td>
            <div class="no-overflow"><p>Excellent delivery and posture!</p></div>
          </td>
        </tr>
        <tr>
          <th>Submission comments</th>
          <td>___picture___ ___name___ - ___time___ ___content___ Show comments Comments (1) Save comment | Cancel</td>
        </tr>
      </table>
    </div>
  `;

  const origFetch = globalThis.fetch;
  try {
    globalThis.fetch = async () => ({
      ok: true,
      text: async () => mockHtml,
    });

    const details = await client.getAssignmentDetails(888);
    assert.equal(details.id, 888);
    assert.equal(details.isSubmitted, true);
    assert.equal(details.isGraded, true);
    assert.equal(details.onlineText, 'https://youtube.com/shorts/sample123');
    assert.equal(details.feedbackComments, 'Excellent delivery and posture!');
    assert.equal(details.submissionComments, '1 comment(s)');
  } finally {
    globalThis.fetch = origFetch;
  }
});

test('downloadAssignmentAttachments downloads files in parallel using bounded concurrency pool', async () => {
  const client = new MoodleClient();
  const tmpDir = path.join(os.tmpdir(), `test_assign_att_${Date.now()}`);

  client.getAssignmentDetails = async () => ({
    id: 999,
    title: 'Lab 4 Assignment',
    attachments: [
      { name: 'lab4_spec.pdf', url: 'https://elearning.vsu.edu.ph/spec.pdf' },
      { name: 'starter_code.zip', url: 'https://elearning.vsu.edu.ph/code.zip' },
    ],
  });

  const downloadedUrls = [];
  client.downloadResource = async (url, dest) => {
    downloadedUrls.push(url);
    await fs.mkdir(path.dirname(dest), { recursive: true });
    await fs.writeFile(dest, 'mock-binary', 'utf8');
    return { savedPath: dest, size: 11, skipped: false };
  };

  try {
    const started = [];
    const res = await client.downloadAssignmentAttachments(999, tmpDir, {
      concurrency: 2,
      onStart: (ev) => started.push(ev.index),
    });

    assert.equal(res.id, 999);
    assert.equal(res.downloadCount, 2);
    assert.equal(downloadedUrls.length, 2);
    assert.equal(started.length, 2);
  } finally {
    try { await fs.rm(tmpDir, { recursive: true, force: true }); } catch {}
  }
});


test('native UTC start-only calendar events keep their implicit ends', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'vsuee-calendar-end-'));
  try {
    const startOnlyFixtures = [
      ['101', '20301212T040000Z', ':', []],
      ['102', '20301231T235959Z', ';VALUE=DATE-TIME:', [
        'BEGIN:VALARM', 'ACTION:DISPLAY', 'DESCRIPTION:Fixture', 'TRIGGER:-PT1M',
        'REPEAT:1', 'DURATION:PT1M', 'END:VALARM',
      ]],
      ['103', '20300228T000000Z', ':', []],
      ['106', '20300303T010000Z', ':', []],
      ['107', '20300303T020000Z', ':', []],
      ['105', '20300302T000000Z', ';X-LABEL="Course: one":', []],
      ['104', '20300301T000000Z', ':', [
        'BEGIN:VAL', ' ARM', 'ACTION:DISPLAY', 'DESCRIPTION:Folded fixture', 'TRIGGER:-PT1M',
        'REPEAT:1', 'DURATION:PT1M', 'END:VALARM',
      ]],
    ];
    const event = (id, startLine, extra = []) => [
      'BEGIN:VEVENT', 'UID:' + id + '@example.invalid', 'DTSTAMP:20200101T000000Z',
      startLine, 'SUMMARY:Fixture ' + id, ...extra, 'END:VEVENT',
    ];
    const calendar = [
      'BEGIN:VCALENDAR', 'VERSION:2.0', 'PRODID:-//Offline test//EN',
      ...startOnlyFixtures.flatMap(([id, start, separator, extra]) => {
        const lines = event(id, 'DTSTART' + separator + start, extra);
        if (id === '106') lines.splice(0, 1, 'begin:v', ' event');
        if (id === '107') lines.splice(2, 0, 'DESCRIPTION:RSVP about END:VE', ' VENT examples');
        return lines;
      }),
      ...event('202', 'DTSTART:20301213T040000Z', ['DTEND:20301213T060000Z']),
      'END:VCALENDAR', '',
    ].join('\r\n');
    const client = {
      sesskey: 'offline-fixture',
      baseUrl: 'https://example.invalid',
      async fetchWithAuth() {
        return { ok: true, text: async () => calendar };
      },
      async getTimeline() {
        return [
          { id: 101, courseid: 5, assignmentDueModuleId: 1, timestart: '2030-12-12T04:00:00Z', name: 'Same deadline' },
          { id: 303, courseid: 5, timestart: '2030-12-14T04:00:00Z', name: 'Timeline control' },
        ];
      },
      async getAssignments() {
        return [{ id: 1, courseid: 5, duedate: '2030-12-12T04:00:00Z' }];
      },
    };
    const dest = path.join(dir, 'fake.ics');
    const { eventCount } = await MoodleClient.prototype.exportCalendarIcs.call(client, dest, { includeAlarms: false });
    assert.equal(eventCount, 9);
    const ics = await fs.readFile(dest, 'utf8');
    const events = [...ics.matchAll(/^BEGIN:VEVENT\r\n([\s\S]*?)^END:VEVENT\r\n/gm)].map(m => m[1]);
    assert.equal(events.length, 9);
    const row = (uid) => {
      const matching = events.find(e => e.split('\r\n').includes('UID:' + uid));
      assert.ok(matching, uid);
      return matching;
    };
    assert.match(row('202@example.invalid'), /DTSTART:20301213T040000Z\r\nDTEND:20301213T060000Z\r\n/);
    assert.match(row('vsuee-timeline-303@elearning.vsu.edu.ph'), /DTSTART:20301214T040000Z\r\nDTEND:20301214T050000Z\r\n/);
    assert.doesNotMatch(ics, /UID:vsuee-(?:timeline-101|assign-1)@/);
    for (const [id, start] of startOnlyFixtures) {
      const record = row(id + '@example.invalid');
      assert.ok(record.includes('DTSTART:' + start + '\r\n'), id);
      assert.doesNotMatch(record, /^DTEND[:;]/m, id + ' must keep its implicit end');
      assert.doesNotMatch(record, /^DURATION[:;]/m, id + ' must not copy a nested alarm duration');
    }
  } finally {
    await fs.rm(dir, { force: true, recursive: true });
  }
});

test('native UTC calendar events keep positive event durations', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'vsuee-calendar-duration-'));
  try {
    const valid = ['PT90M', '+P2DT3H', 'P1W', 'P2D', 'PT45S', 'PT2H15M20S', 'P0DT0H0M1S', 'pt15m'];
    const invalid = ['P', 'PT', 'P1DT', 'PT1M2H', '-PT10M', 'PT0S', 'P1W1D', 'PT1H2S'];
    const cases = [
      ...valid.map((duration, i) => ({ label: 'valid-' + i, duration, shouldKeepDuration: true })),
      ...invalid.map((duration, i) => ({ label: 'invalid-' + i, duration, shouldKeepDuration: false })),
      { label: 'explicit-end', duration: 'PT90M', end: '20300101T063000Z', shouldKeepDuration: false },
    ];
    const calendar = [
      'BEGIN:VCALENDAR', 'VERSION:2.0', 'PRODID:-//Offline test//EN',
      ...cases.flatMap(({ label, duration, end }) => [
        'BEGIN:VEVENT', 'UID:' + label + '@example.invalid', 'DTSTAMP:20200101T000000Z',
        'DTSTART:20300101T040000Z', 'DURATION:' + duration, ...(end ? ['DTEND:' + end] : []),
        'SUMMARY:Duration fixture', 'END:VEVENT',
      ]),
      'END:VCALENDAR', '',
    ].join('\r\n');
    const client = {
      sesskey: 'offline-fixture',
      baseUrl: 'https://example.invalid',
      async fetchWithAuth() { return { ok: true, text: async () => calendar }; },
      async getTimeline() { return []; },
      async getAssignments() { return []; },
    };
    const dest = path.join(dir, 'duration.ics');
    const { eventCount, skippedUnresolvedCalendarTimes } = await MoodleClient.prototype.exportCalendarIcs.call(client, dest, { includeAlarms: false });
    assert.equal(skippedUnresolvedCalendarTimes, invalid.length);
    assert.equal(eventCount, valid.length + 1);
    const ics = await fs.readFile(dest, 'utf8');
    const events = [...ics.matchAll(/^BEGIN:VEVENT\r\n([\s\S]*?)^END:VEVENT\r\n/gm)].map(m => m[1]);
    assert.equal(events.length, eventCount);
    for (const { label, duration, end, shouldKeepDuration } of cases) {
      const lines = events.find(row => row.startsWith('UID:' + label + '@example.invalid\r\n'))?.split('\r\n');
      if (!shouldKeepDuration && !end) {
        assert.equal(lines, undefined, label + ' must not turn into an invented end');
        continue;
      }
      assert.ok(lines, label);
      assert.ok(lines.includes('DTSTART:20300101T040000Z'), label);
      const actual = lines.filter(line => line.startsWith('DURATION:'));
      assert.deepEqual(actual, shouldKeepDuration ? ['DURATION:' + duration.toUpperCase()] : [], label);
      if (shouldKeepDuration) assert.ok(!lines.some(line => line.startsWith('DTEND:')), label);
      if (end) assert.ok(lines.includes('DTEND:' + end), label);
    }
  } finally {
    await fs.rm(dir, { force: true, recursive: true });
  }
});

test('native all-day calendar events retain civil dates and exclusive ends', async (t) => {
  const cases = [
    ['implicit', 'DTSTART;VALUE=DATE:20300228', [], ['DTSTART;VALUE=DATE:20300228']],
    ['span', 'DTSTART;VALUE="DATE":20301231', ['DTEND;VALUE=DATE:20310102'],
      ['DTSTART;VALUE=DATE:20301231', 'DTEND;VALUE=DATE:20310102']],
    ['leap', 'dtstart;value=date:20320229', ['DURATION:P2D'],
      ['DTSTART;VALUE=DATE:20320229', 'DURATION:P2D']],
    ['week', 'DTSTART;VALUE=DATE:20300301', ['DURATION:P1W'],
      ['DTSTART;VALUE=DATE:20300301', 'DURATION:P1W']],
    ['timed', 'DTSTART;X-LABEL="Example;VALUE=DATE: text":20300228T000000Z', ['DTEND:20300228T010000Z'],
      ['DTSTART:20300228T000000Z', 'DTEND:20300228T010000Z']],
    ['hours', 'DTSTART;VALUE=DATE:20300302', ['DURATION:PT24H'], null],
    ['bad-end', 'DTSTART;VALUE=DATE:20300302', ['DTEND;VALUE=DATE:20300302'], null],
    ['backward', 'DTSTART;VALUE=DATE:20300302', ['DTEND;VALUE=DATE:20300301'], null],
    ['end-untyped', 'DTSTART;VALUE=DATE:20300302', ['DTEND:20300303'], null],
    ['end-timed', 'DTSTART;VALUE=DATE:20300302', ['DTEND:20300303T000000Z'], null],
    ['777', 'DTSTART;VALUE=DATE:20300229', [], null],
  ];
  // Compare Gregorian boundary dates with an independent UTC round-trip.
  for (const year of [1900, 1999, 2000, 2032, 2100, 2400]) {
    for (let month = 0; month <= 13; month++) {
      for (const day of [0, 1, 27, 28, 29, 30, 31, 32]) {
        const candidate = String(year) + String(month).padStart(2, '0') + String(day).padStart(2, '0');
        const normalized = new Date(Date.UTC(year, month - 1, day)).toISOString().slice(0, 10).replace(/-/g, '');
        const start = 'DTSTART;VALUE=DATE:' + candidate;
        cases.push(['oracle-' + candidate, start, [], candidate === normalized ? [start] : null]);
      }
    }
  }
  const calendar = [
    'BEGIN:VCALENDAR', 'VERSION:2.0', 'PRODID:-//Offline fixture//EN',
    ...cases.flatMap(([id, start, extra]) => [
      'BEGIN:VEVENT', 'UID:' + id + '@example.invalid', 'DTSTAMP:20200101T000000Z',
      start, ...extra, 'SUMMARY:' + id, 'END:VEVENT',
    ]),
    'END:VCALENDAR', '',
  ].join('\r\n');
  const client = {
    sesskey: 'offline-fixture', baseUrl: 'https://example.invalid',
    async fetchWithAuth() { return { ok: true, text: async () => calendar }; },
    async getTimeline() { return [{ id: 777, timestart: '2030-03-01T00:00:00Z', name: 'Dated fallback' }]; },
    async getAssignments() { return []; },
  };
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'vsuee-calendar-date-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const dest = path.join(dir, 'all-day.ics');
  const { eventCount } = await MoodleClient.prototype.exportCalendarIcs.call(client, dest, { includeAlarms: false });
  const ics = await fs.readFile(dest, 'utf8');
  const rows = [...ics.matchAll(/^BEGIN:VEVENT\r\n([\s\S]*?)^END:VEVENT\r\n/gm)].map(m => m[1].split('\r\n'));
  for (const [id, , , expected] of cases) {
    const matches = rows.filter(lines => lines.includes('UID:' + id + '@example.invalid'));
    if (!expected) {
      assert.equal(matches.length, 0, id + ' is malformed, not an implicit one-day event');
      continue;
    }
    assert.equal(matches.length, 1, id);
    assert.deepEqual(matches[0].filter(line => /^(?:DTSTART|DTEND|DURATION)[:;]/.test(line)), expected, id);
  }
  const fallback = rows.find(lines => lines.includes('UID:vsuee-timeline-777@elearning.vsu.edu.ph'));
  assert.ok(fallback?.includes('DTSTART:20300301T000000Z'), 'malformed native date does not suppress valid fallback');
  const expectedCount = cases.filter(([, , , expected]) => expected !== null).length + 1;
  assert.equal(eventCount, expectedCount);
  assert.equal(rows.length, expectedCount);
});

test('calendar writer rejects malformed date-only records without timing fallbacks', () => {
  const events = [
    { uid: 'bad-date', nativeDate: true, dtstart: '20300229' },
    { uid: 'missing-date', nativeDate: true },
    { uid: 'bad-end', nativeDate: true, dtstart: '20300302', dtend: '20300301' },
    { uid: 'bad-duration', nativeDate: true, dtstart: '20300302', nativeDuration: 'PT2H' },
    { uid: 'valid-date', nativeDate: true, dtstart: '20320301' },
    { uid: 'timed', dtstart: '20300302T120000Z', dtend: '20300302T130000Z' },
  ];
  const result = generateIcsCalendar(events, { includeAlarms: false });
  assert.deepEqual([...result.matchAll(/^UID:(.+)\r?$/gm)].map(m => m[1]), ['valid-date', 'timed']);
  assert.match(result, /DTSTART;VALUE=DATE:20320301\r\nSUMMARY:/);
  assert.match(result, /DTSTART:20300302T120000Z\r\nDTEND:20300302T130000Z\r\n/);
});

test('native calendar keeps timezone definitions and wall times or admits a timeline fallback', async (t) => {
  const fixed = 'Asia/Manila', eastern = 'School/Eastern', conflict = 'Fixture/Conflict';
  const malformed = 'Fixture/Malformed', blank = 'Fixture/Blank', padded = 'Fixture/Padded';
  const parameterized = 'Fixture/Parameterized', paramConflict = 'Fixture/ParameterConflict';
  const transitionConflict = 'Fixture/TransitionConflict';
  const obs = (kind, date, from, to, rule) => [
    'BEGIN:' + kind, 'DTSTART:' + date, 'TZOFFSETFROM:' + from, 'TZOFFSETTO:' + to,
    ...(rule ? ['RRULE:' + rule] : []), 'END:' + kind,
  ];
  const ph = obs('STANDARD', '19700101T000000', '+0800', '+0800');
  const winter = obs('STANDARD', '20071104T020000', '-0400', '-0500', 'FREQ=YEARLY;BYMONTH=11;BYDAY=1SU');
  const summer = obs('DAYLIGHT', '20070311T020000', '-0500', '-0400', 'FREQ=YEARLY;BYMONTH=3;BYDAY=2SU');
  const zone = (id, ...parts) => ['BEGIN:VTIMEZONE', 'TZID:' + id, ...parts.flat(), 'END:VTIMEZONE'];
  const withParam = (id) => zone(id, ph).map(line => line === 'TZID:' + id ? 'TZID;X-LABEL="Reference: Campus":' + id : line);
  const stamp = (field, id, date) => field + ';TZID=' + id + ':' + date;
  const row = (tz, start, end) => [stamp('DTSTART', tz, start), stamp('DTEND', tz, end)];
  const cases = [
    ['ph', row(fixed, '20301212T120000', '20301212T130000')],
    ['fall', row(eastern, '20071104T013000', '20071104T023000')],
    ['spring', row(eastern, '20070311T013000', '20070311T033000')],
    ['gap', [stamp('DTSTART', eastern, '20070311T023000')]],
    ['mixed', [stamp('DTSTART', fixed, '20301212T120000'), 'DTEND:20301212T050000Z']],
    ['duration', [stamp('DTSTART', eastern, '20070310T120000'), 'DURATION:P1D']],
    ['float', ['DTSTART:20300715T090000', 'DTEND:20300715T103000']],
    ['utc', ['DTSTART:20300715T090000Z', 'DTEND:20300715T103000Z']],
    ['utc-case', ['DTSTART:20300715t090000z', 'DTEND:20300715t103000z'],
      ['DTSTART:20300715T090000Z', 'DTEND:20300715T103000Z']],
    ['utc-open-case', ['DTSTART:20300716t090000z'], ['DTSTART:20300716T090000Z']],
    ['params', row(parameterized, '20301212T120000', '20301212T130000')],
    ['date', ['DTSTART;VALUE=DATE:20300715', 'DTEND;VALUE=DATE:20300716']],
  ];
  const rejected = [
    ['771', row('Fixture/Missing', '20300617T090000', '20300617T103000')],
    ['772', row(conflict, '20300617T090000', '20300617T103000')],
    ['773', [stamp('DTSTART', fixed, '20300617T090000'), stamp('DTEND', 'Fixture/Missing', '20300617T103000')]],
    ['774', row(malformed, '20300617T090000', '20300617T103000')],
    ['775', row(blank, '20300617T090000', '20300617T103000')],
    ['776', []],
    ['777', row(padded, '20300617T090000', '20300617T103000')],
    ['778', row(paramConflict, '20300617T090000', '20300617T103000')],
    ['779', row(fixed, '20300617T090000', '20300617T090000')],
    ['780', ['DTSTART:20300715T103000', 'DTEND:20300715T090000']],
    ['781', row(transitionConflict, '20300617T090000', '20300617T103000')],
  ];
  const native = [
    'BEGIN:VCALENDAR', 'VERSION:2.0', 'PRODID:-//Offline fixture//EN',
    ...[...cases, ...rejected].flatMap(([id, timing]) => [
      'BEGIN:VEVENT', 'UID:' + id + '@example.invalid', 'DTSTAMP:20200101T000000Z',
      ...timing, 'SUMMARY:Fixture ' + id, 'CATEGORIES:Course ' + (rejected.some(([rejectedId]) => rejectedId === id) ? '9' : '5'), 'END:VEVENT',
    ]),
    ...zone(fixed, ph), ...zone(eastern, winter, summer), ...zone('Fixture/Unused', ph),
    ...zone(conflict, ph), ...zone(conflict, obs('STANDARD', '19700101T000000', '+0700', '+0700')),
    ...zone(malformed, ph), ...zone(malformed, ['TZID:' + malformed, ...ph]),
    ...zone(blank, ['TZID:', ...ph]), ...zone(padded + ' ', ph), ...zone(fixed + ' ', ph),
    ...withParam(parameterized), ...zone(paramConflict, ph), ...withParam(paramConflict),
    ...zone(transitionConflict, ph, obs('DAYLIGHT', '19700101T000000', '+080000', '+0900')),
    'END:VCALENDAR', '',
  ].join('\r\n');
  const client = {
    sesskey: 'offline-fixture', baseUrl: 'https://example.invalid',
    async fetchWithAuth() { return { ok: true, text: async () => native }; },
    async getTimeline() { return rejected.map(([id]) => ({ id: Number(id), courseid: 9, timestart: '2030-06-17T06:00:00Z', name: 'Fallback ' + id })); },
    async getAssignments() { return []; },
  };
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'vsuee-calendar-zone-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const dest = path.join(dir, 'zone.ics');
  const receipt = await MoodleClient.prototype.exportCalendarIcs.call(client, dest, { includeAlarms: false });
  const result = (await fs.readFile(dest, 'utf8')).replace(/\r\n[ \t]/g, '');
  const events = [...result.matchAll(/^BEGIN:VEVENT\r\n([\s\S]*?)^END:VEVENT\r\n/gm)].map(m => m[1].split('\r\n'));
  for (const [id, timing, expected = timing] of cases) {
    const event = events.find(lines => lines.includes('UID:' + id + '@example.invalid'));
    assert.deepEqual(event?.filter(s => /^(?:DTSTART|DTEND|DURATION)[:;]/.test(s)), expected, id);
  }
  for (const [id] of rejected) {
    assert.ok(!events.some(lines => lines.includes('UID:' + id + '@example.invalid')), id);
    const fallback = events.find(lines => lines.includes('UID:vsuee-timeline-' + id + '@elearning.vsu.edu.ph'));
    assert.ok(fallback?.includes('DTSTART:20300617T060000Z'), id + ' fallback');
  }
  assert.equal(receipt.eventCount, cases.length + rejected.length);
  assert.equal(receipt.skippedUnresolvedCalendarTimes, rejected.length);
  assert.equal(events.length, receipt.eventCount);
  const zones = [...result.matchAll(/^BEGIN:VTIMEZONE\r\n([\s\S]*?)^END:VTIMEZONE\r\n/gm)].map(m => m[1]);
  assert.equal(zones.length, 3, 'only used, uniquely defined timezone blocks are included');
  const scoped = await MoodleClient.prototype.exportCalendarIcs.call(client, path.join(dir, 'course.ics'), {
    courseId: 5, includeAlarms: false,
  });
  assert.equal(scoped.eventCount, cases.length);
  assert.equal(scoped.skippedUnresolvedCalendarTimes, undefined, 'other courses do not affect warning counts');
  for (const [id, parts] of [[fixed, [ph]], [eastern, [winter, summer]], [parameterized, [ph]]]) {
    const matched = zones.filter(z => z.split('\r\n').includes('TZID:' + id));
    assert.equal(matched.length, 1, id);
    for (const part of parts) {
      const section = matched[0].split(part[0] + '\r\n')[1]?.split(part.at(-1) + '\r\n')[0];
      for (const field of part.slice(1, -1)) assert.ok(section?.split('\r\n').includes(field), id + ' ' + field);
    }
  }
});

test('calendar CLI reports unresolved native time without mixing JSON and warnings', async (t) => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'vsuee-calendar-unresolved-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const fixture = [
    'BEGIN:VCALENDAR', 'VERSION:2.0', 'PRODID:-//Offline fixture//EN',
    'BEGIN:VEVENT', 'UID:unfinished@example.invalid', 'DTSTAMP:20200101T000000Z',
    'DTSTART;TZID=Fixture/Missing:20300617T090000', 'SUMMARY:Unavailable rule', 'END:VEVENT',
    'END:VCALENDAR', '',
  ].join('\r\n');
  const setup = `
    import { MoodleClient } from './lib/moodle-client.mjs';
    globalThis.fetch = () => { throw new Error('Unexpected external fetch'); };
    const exportCalendarIcs = MoodleClient.prototype.exportCalendarIcs;
    MoodleClient.prototype.exportCalendarIcs = (dest, options) => exportCalendarIcs.call({
      sesskey: 'offline-fixture', baseUrl: 'https://example.invalid',
      fetchWithAuth: async () => ({ ok: true, text: async () => dest.includes('malformed-envelope')
        ? ${JSON.stringify(fixture.replace('VERSION:2.0', 'VERSION:2.0\r\nFICTIONAL_PRIVATE_DETAIL')
          .replace('DTSTART;TZID=Fixture/Missing:20300617T090000', 'DTSTART:20300617T090000Z'))}
        : dest.includes('malformed') ? ${JSON.stringify(fixture.replace('END:VEVENT', 'END:VTODO'))}
          : ${JSON.stringify(fixture)} }),
      getTimeline: async () => [
        { id: 42, name: 'Verified fixture event', timestart: '2030-06-17T04:00:00Z' },
      ], getAssignments: async () => [],
    }, dest, options);
    process.argv = [process.execPath, 'bin/vsuee.mjs', 'calendar',
      '--no-assignments', '--export', ...process.argv.slice(1)];
    await import('./bin/vsuee.mjs');
  `;
  const json = runVsueeCliFixture(dir, setup, [path.join(dir, 'machine.ics'), '--json']);
  assert.equal(json.status, 0, json.stderr);
  assert.equal(json.stderr, '');
  assert.equal(JSON.parse(json.stdout).skippedUnresolvedCalendarTimes, 1);
  assert.equal(JSON.parse(json.stdout).eventCount, 1);
  const human = runVsueeCliFixture(dir, setup, [path.join(dir, 'human.ics')]);
  assert.equal(human.status, 0, human.stderr);
  assert.match(human.stderr, /Skipped 1 calendar event/);
  const malformed = runVsueeCliFixture(dir, setup, [path.join(dir, 'malformed.ics'), '--json']);
  assert.equal(malformed.status, 0, malformed.stderr);
  assert.equal(malformed.stderr, '');
  assert.equal(JSON.parse(malformed.stdout).nativeCalendarMalformed, true);
  const envelopePath = path.join(dir, 'malformed-envelope.ics');
  const envelope = runVsueeCliFixture(dir, setup, [envelopePath]);
  assert.equal(envelope.status, 0, envelope.stderr);
  assert.match(envelope.stderr, /Some native calendar data was malformed/);
  assert.doesNotMatch(envelope.stderr, /Only synthesized|FICTIONAL_PRIVATE_DETAIL/);
  assert.match(await fs.readFile(envelopePath, 'utf8'), /SUMMARY:Unavailable rule/);
  const jsonEnvelopePath = path.join(dir, 'malformed-envelope-json.ics');
  const jsonEnvelope = runVsueeCliFixture(dir, setup, [jsonEnvelopePath, '--json']);
  assert.equal(jsonEnvelope.status, 0, jsonEnvelope.stderr);
  assert.equal(jsonEnvelope.stderr, '');
  const jsonReceipt = JSON.parse(jsonEnvelope.stdout);
  assert.equal(jsonReceipt.nativeCalendarMalformed, true);
  assert.equal(jsonReceipt.eventCount, 2);
  assert.doesNotMatch(jsonEnvelope.stdout, /FICTIONAL_PRIVATE_DETAIL/);
  const jsonIcs = await fs.readFile(jsonEnvelopePath, 'utf8');
  assert.match(jsonIcs, /SUMMARY:Unavailable rule/);
  assert.match(jsonIcs, /SUMMARY:Verified fixture event/);
  assert.doesNotMatch(jsonIcs, /FICTIONAL_PRIVATE_DETAIL/);
});

for (const [kind, json, existing] of [
  ['unresolved', false, false],
  ['unresolved', false, true],
  ['unresolved', true, false],
  ['unresolved', true, true],
  ['empty', false, false],
  ['empty', false, true],
  ['empty', true, false],
  ['empty', true, true],
  ['mixed', false, false],
  ['mixed', true, true],
]) {
  test(`calendar CLI distinguishes empty from unresolved output: ${kind}, ${json ? 'JSON' : 'text'}, ${existing ? 'existing' : 'fresh'}`, async (t) => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'vsuee-calendar-diagnostic-'));
    t.after(() => fs.rm(dir, { recursive: true, force: true }));
    const fixture = [
      'BEGIN:VCALENDAR', 'VERSION:2.0', 'PRODID:-//Offline fixture//EN',
      ...(kind === 'empty' ? [] : [
        'BEGIN:VEVENT', 'UID:hidden-fixture@example.invalid', 'DTSTAMP:20200101T000000Z',
        'DTSTART;TZID=Fixture/Missing:20300617T090000',
        'SUMMARY:DO_NOT_PRINT_RAW_EVENT', 'END:VEVENT',
      ]),
      'END:VCALENDAR', '',
    ].join('\r\n');
    const destination = path.join(dir, 'calendar.ics');
    const previous = Buffer.from('prior exact unchanged bytes');
    if (existing) await fs.writeFile(destination, previous);
    const timeline = kind === 'mixed'
      ? [{ id: 42, name: 'Verified fixture event', timestart: '2030-06-17T04:00:00Z' }]
      : [];
    const setup = `
      import { MoodleClient } from './lib/moodle-client.mjs';
      globalThis.fetch = () => { throw new Error('Unexpected external fetch'); };
      const exportCalendarIcs = MoodleClient.prototype.exportCalendarIcs;
      MoodleClient.prototype.exportCalendarIcs = (dest, options) => exportCalendarIcs.call({
        sesskey: 'offline-fixture', baseUrl: 'https://example.invalid',
        fetchWithAuth: async () => ({ ok: true, text: async () => ${JSON.stringify(fixture)} }),
        getTimeline: async () => ${JSON.stringify(timeline)}, getAssignments: async () => [],
      }, dest, options);
      process.argv = [process.execPath, 'bin/vsuee.mjs', 'calendar',
        '--period', 'recentupcoming', '--no-assignments', '--export', ...process.argv.slice(1)];
      await import('./bin/vsuee.mjs');
    `;
    const result = runVsueeCliFixture(dir, setup, [destination, ...(json ? ['--json'] : [])]);
    assert.doesNotMatch(result.stdout + result.stderr, /DO_NOT_PRINT_RAW_EVENT|hidden-fixture/);

    if (kind === 'mixed') {
      assert.equal(result.status, 0, result.stderr);
      assert.match(await fs.readFile(destination, 'utf8'), /SUMMARY:Verified fixture event/);
      if (json) {
        assert.equal(result.stderr, '');
        const payload = JSON.parse(result.stdout);
        assert.equal(payload.eventCount, 1);
        assert.equal(payload.skippedUnresolvedCalendarTimes, 1);
      } else {
        assert.match(result.stderr, /Skipped 1 calendar event/);
      }
      return;
    }

    assert.equal(result.status, 1, result.stdout + result.stderr);
    if (existing) assert.deepEqual(await fs.readFile(destination), previous);
    else await assert.rejects(fs.stat(destination), { code: 'ENOENT' });
    const generic = 'No exportable events were found. The export was not written.';
    const expected = kind === 'unresolved'
      ? generic + ' Calendar events with unresolved times were skipped.'
      : generic;
    if (json) {
      assert.equal(result.stdout, '');
      assert.deepEqual(JSON.parse(result.stderr), { error: true, message: expected });
    } else {
      assert.equal(result.stderr.trim(), '[VSUEE Error] ' + expected);
    }
  });
}

test('default calendar with no exportable events preserves the previous file', async (t) => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'vsuee-calendar-empty-default-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const client = new MoodleClient();
  client.getTimeline = async () => [];
  client.getAssignments = async () => [];

  const existing = path.join(dir, 'calendar.ics');
  const freshDir = path.join(dir, 'fresh');
  const prior = Buffer.from('prior export bytes');
  await fs.writeFile(existing, prior);
  const expected = /No exportable events were found/;

  await assert.rejects(client.exportCalendarIcs(existing), expected);
  await assert.rejects(client.exportCalendarIcs(existing, { period: 'recentupcoming' }), expected);
  assert.deepEqual(await fs.readFile(existing), prior);
  await assert.rejects(client.exportCalendarIcs(path.join(freshDir, 'calendar.ics')), expected);
  await assert.rejects(fs.stat(freshDir), { code: 'ENOENT' });
});

for (const [fault, code] of [['short write', 'ENOSPC'], ['rename refusal', 'EACCES']]) {
  test(`calendar export preserves existing bytes on ${fault}`, async (t) => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'vsuee-calendar-write-failure-'));
    t.after(() => fs.rm(dir, { recursive: true, force: true }));
    const client = new MoodleClient();
    client.getTimeline = async () => [{
      id: 42, name: 'Synthetic due date', timestart: '2026-12-12T04:00:00Z',
    }];
    client.getAssignments = async () => [];
    const output = path.join(dir, 'calendar.ics');
    const fresh = path.join(dir, 'fresh.ics');
    const prior = Buffer.from('prior calendar export');
    await fs.writeFile(output, prior);
    const originalWrite = fs.writeFile;
    const originalRename = fs.rename;
    let injected = 0;
    try {
      if (fault === 'short write') {
        fs.writeFile = async (target, data, ...args) => {
          if (!String(target).startsWith(dir + path.sep) || !String(target).endsWith('.ics')) {
            return originalWrite(target, data, ...args);
          }
          await originalWrite(target, Buffer.from(data).subarray(0, 41), ...args);
          injected++;
          throw Object.assign(new Error('Fixture disk write failure'), { code });
        };
      } else {
        fs.rename = async (from, to) => {
          if (to !== output && to !== fresh) return originalRename(from, to);
          injected++;
          throw Object.assign(new Error('Fixture publish refusal'), { code });
        };
      }
      await assert.rejects(client.exportCalendarIcs(output), { code });
      assert.deepEqual(await fs.readdir(dir), ['calendar.ics']);
      await assert.rejects(client.exportCalendarIcs(fresh), { code });
      await assert.rejects(fs.stat(fresh), { code: 'ENOENT' });
    } finally {
      fs.writeFile = originalWrite;
      fs.rename = originalRename;
    }
    assert.equal(injected, 2);
    assert.deepEqual(await fs.readFile(output), prior);
    assert.deepEqual(await fs.readdir(dir), ['calendar.ics']);
    const retry = await client.exportCalendarIcs(output);
    assert.equal(retry.eventCount, 1);
    assert.match(await fs.readFile(output, 'utf8'), /^BEGIN:VEVENT\r?$/m);
  });
}

test('sanitizePathSegment and resolveContainedPath neutralize traversal and unsafe characters', () => {
  assert.equal(sanitizePathSegment('Lecture 1.pdf'), 'Lecture 1.pdf');
  assert.equal(sanitizePathSegment('..', 'fallback'), 'fallback');
  assert.equal(sanitizePathSegment('.', 'fallback'), 'fallback');
  assert.equal(sanitizePathSegment('...', 'fallback'), 'fallback');
  assert.equal(sanitizePathSegment('   ', 'fallback'), 'fallback');
  assert.equal(sanitizePathSegment('.. ', 'fallback'), 'fallback');
  assert.equal(sanitizePathSegment('report.pdf... '), 'report.pdf');
  assert.equal(sanitizePathSegment('a\x00b\x1fc\x7fd.pdf'), 'abcd.pdf');
  assert.equal(sanitizePathSegment('../../etc/passwd'), '.._.._etc_passwd');
  assert.equal(sanitizePathSegment('a/b\\c:d*e?f"g<h>i|j'), 'a_b_c_d_e_f_g_h_i_j');
  assert.equal(sanitizePathSegment('..', '..'), 'item');
  assert.equal(sanitizePathSegment('CON.txt'), '_CON.txt');
  assert.equal(sanitizePathSegment('lpt9'), '_lpt9');
  assert.equal(sanitizePathSegment('CON.archive.tar.gz'), '_CON.archive.tar.gz');
  assert.equal(sanitizePathSegment('ＮＵＬ'), '_NUL');
  assert.equal(sanitizePathSegment('COM¹.log'), '_COM1.log');

  const base = path.join(os.tmpdir(), 'vsuee-containment-base');
  assert.equal(resolveContainedPath(base, 'sub', 'file.pdf'), path.resolve(base, 'sub', 'file.pdf'));
  assert.throws(() => resolveContainedPath(base, '..'), /Refusing path outside target directory/);
  assert.throws(() => resolveContainedPath(base, '../outside.txt'), /Refusing path outside target directory/);
  assert.throws(() => resolveContainedPath(base, '../vsuee-containment-base-sibling/file.txt'), /Refusing path outside target directory/);
  assert.throws(() => resolveContainedPath(base, path.resolve(os.tmpdir(), 'escape.txt')), /Refusing path outside target directory/);
});

test('assignment date parser validates offset boundaries without DST rollover', () => {
  assert.equal(parseCalendarAssignmentDate('2026-03-08T01:59:59-05:00')?.toISOString(), '2026-03-08T06:59:59.000Z');
  assert.equal(parseCalendarAssignmentDate('2026-03-08T03:00:00-04:00')?.toISOString(), '2026-03-08T07:00:00.000Z');
  assert.equal(parseCalendarAssignmentDate('2026-03-08T02:61:00-05:00'), null);
  assert.equal(parseCalendarAssignmentDate('2026-03-08T02:00:00+24:00'), null);
});

test('unique download names avoid case-insensitive collisions deterministically', async (t) => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'vsuee-portable-name-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  await fs.writeFile(path.join(dir, 'Report.pdf'), 'existing');
  const client = new MoodleClient();
  const uri = 'data:application/pdf;base64,' + Buffer.from('new payload').toString('base64');
  const first = await client.downloadResource(uri, dir, {
    isDir: true,
    uniqueNames: true,
    defaultName: 'report.pdf',
  });
  assert.equal(path.basename(first.savedPath), 'report (1).pdf');
  const second = await client.downloadResource(uri, dir, {
    isDir: true,
    uniqueNames: true,
    defaultName: 'REPORT.pdf',
  });
  assert.equal(path.basename(second.savedPath), 'REPORT (2).pdf');
});

test('concurrent case and Unicode-equivalent names reserve distinct outputs', async (t) => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'vsuee-concurrent-portable-name-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const client = new MoodleClient();
  const uri = 'data:application/pdf;base64,' + Buffer.from('concurrent payload').toString('base64');
  const results = await Promise.all([
    client.downloadResource(uri, dir, { isDir: true, uniqueNames: true, skipExisting: false, defaultName: 'Résumé.pdf' }),
    client.downloadResource(uri, dir, { isDir: true, uniqueNames: true, skipExisting: false, defaultName: 'Re\u0301sume\u0301.pdf' }),
    client.downloadResource(uri, dir, { isDir: true, uniqueNames: true, skipExisting: false, defaultName: 'RÉSUMÉ.pdf' }),
  ]);
  assert.equal(new Set(results.map(result => path.basename(result.savedPath))).size, 3);
  const canonicalName = name => name.normalize('NFKC').toLowerCase();
  assert.deepEqual(
    (await fs.readdir(dir)).map(canonicalName).sort(),
    ['résumé (1).pdf', 'résumé (2).pdf', 'résumé.pdf'],
  );
  for (const result of results) {
    assert.deepEqual(await fs.readFile(result.savedPath), Buffer.from('concurrent payload'));
  }
});

test('concurrent overlapping generated names preserve distinct payloads without collisions', async (t) => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'vsuee-concurrent-generated-name-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  await fs.writeFile(path.join(dir, 'report.pdf'), 'existing payload');
  const client = new MoodleClient();
  const payloads = [Buffer.from('report payload'), Buffer.from('generated payload')];
  const uris = payloads.map(payload => 'data:application/pdf;base64,' + payload.toString('base64'));
  const results = await Promise.all([
    client.downloadResource(uris[0], dir, {
      isDir: true,
      uniqueNames: true,
      skipExisting: false,
      defaultName: 'report.pdf',
    }),
    client.downloadResource(uris[1], dir, {
      isDir: true,
      uniqueNames: true,
      skipExisting: false,
      defaultName: 'REPORT (1).pdf',
    }),
  ]);
  const canonicalName = name => name.normalize('NFKC').toLowerCase();
  const names = await fs.readdir(dir);
  const canonicalNames = names.map(canonicalName);
  assert.equal(new Set(canonicalNames).size, names.length);
  assert.equal(names.length, 3);
  const savedPayloads = await Promise.all(names.map(name => fs.readFile(path.join(dir, name))));
  assert.deepEqual(savedPayloads.map(payload => payload.toString()).sort(), [
    'existing payload',
    'generated payload',
    'report payload',
  ]);
});

test('parseContentDispositionFilename decodes RFC 5987 and survives literal percent signs without URIError', () => {
  assert.equal(
    parseContentDispositionFilename('attachment; filename="100%_Review.pdf"'),
    '100%_Review.pdf',
  );
  assert.equal(
    parseContentDispositionFilename('attachment; filename="fallback.pdf"; filename*=UTF-8\'\'100%25_R%C3%A9sum%C3%A9.pdf'),
    '100%_Résumé.pdf',
  );
  assert.equal(
    parseContentDispositionFilename("attachment; filename*=utf-8'en'100%_Malformed.pdf"),
    '100%_Malformed.pdf',
  );
  assert.equal(
    parseContentDispositionFilename('inline; filename=notes%20final.txt'),
    'notes final.txt',
  );
  assert.equal(parseContentDispositionFilename(''), '');
});

test('downloadResource contains folder scraping, Content-Disposition traversal, literal %, and caps folder depth', async (t) => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'vsuee-dl-traversal-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const destDir = path.join(root, 'downloads');
  const client = new MoodleClient({ baseUrl: 'https://elearning.vsu.edu.ph' });
  const origFetch = globalThis.fetch;

  const makeStream = (text) => new ReadableStream({
    start(controller) {
      controller.enqueue(Buffer.from(text));
      controller.close();
    },
  });

  try {
    // 1. Folder HTML with traversal filenames (../../pwn.txt, .., .)
    globalThis.fetch = async (url) => {
      if (url.includes('/mod/folder/view.php?id=10')) {
        return {
          ok: true,
          status: 200,
          url,
          headers: new Headers({ 'content-type': 'text/html; charset=utf-8' }),
          text: async () => `
            <span class="fp-filename"><a href="https://elearning.vsu.edu.ph/pluginfile.php/1/a.txt">../../pwn.txt</a></span>
            <span class="fp-filename"><a href="https://elearning.vsu.edu.ph/pluginfile.php/2/b.txt">..</a></span>
            <span class="fp-filename"><a href="https://elearning.vsu.edu.ph/pluginfile.php/3/c.txt">.</a></span>
          `,
        };
      }
      return {
        ok: true,
        status: 200,
        url,
        headers: new Headers({
          'content-type': 'text/plain',
          'content-disposition': 'attachment; filename="100%_Review.pdf"',
          'content-length': '7',
        }),
        body: makeStream('payload'),
      };
    };

    const folderRes = await client.downloadResource(
      'https://elearning.vsu.edu.ph/mod/folder/view.php?id=10',
      destDir,
    );
    assert.equal(folderRes.isFolder, true);
    assert.equal(folderRes.fileCount, 3);
    // Nothing escaped above destDir into root
    assert.deepEqual(await fs.readdir(root), ['downloads']);

    // 2. Content-Disposition with literal % and traversal filenames
    const cdDir = path.join(root, 'cd');
    globalThis.fetch = async (url) => ({
      ok: true,
      status: 200,
      url,
      headers: new Headers({
        'content-type': 'application/pdf',
        'content-disposition': url.includes('pct')
          ? 'attachment; filename="100%_Review.pdf"'
          : url.includes('dotdot')
            ? 'attachment; filename=".."'
            : 'attachment; filename="../../escape.pdf"',
        'content-length': '7',
      }),
      body: makeStream('pdfdata'),
    });

    const pctRes = await client.downloadResource('https://elearning.vsu.edu.ph/pluginfile.php/pct', cdDir, { isDir: true });
    assert.equal(path.basename(pctRes.savedPath), '100%_Review.pdf');
    assert.equal(path.dirname(pctRes.savedPath), cdDir);

    const dotdotRes = await client.downloadResource('https://elearning.vsu.edu.ph/pluginfile.php/dotdot', cdDir, { isDir: true, defaultName: 'safe_default' });
    assert.equal(path.dirname(dotdotRes.savedPath), cdDir);
    assert.equal(path.basename(dotdotRes.savedPath), 'safe_default.pdf');

    const escRes = await client.downloadResource('https://elearning.vsu.edu.ph/pluginfile.php/esc', cdDir, { isDir: true });
    assert.equal(path.dirname(escRes.savedPath), cdDir);
    assert.equal(await fs.stat(path.join(root, 'escape.pdf')).catch(() => null), null);

    // 3. Infinite / deeply nested folder HTML triggers recursion depth cap
    let depthCalls = 0;
    globalThis.fetch = async (url) => {
      depthCalls++;
      return {
        ok: true,
        status: 200,
        url,
        headers: new Headers({ 'content-type': 'text/html; charset=utf-8' }),
        text: async () => `<span class="fp-filename"><a href="https://elearning.vsu.edu.ph/pluginfile.php/${depthCalls}/nested">sub_${depthCalls}</a></span>`,
      };
    };
    await assert.rejects(
      client.downloadResource('https://elearning.vsu.edu.ph/mod/folder/view.php?id=loop', path.join(root, 'loop'), { maxFolderDepth: 3 }),
      /Maximum folder recursion depth \(3\) exceeded/,
    );
    assert.equal(depthCalls, 4);
  } finally {
    globalThis.fetch = origFetch;
  }
});

test('downloadAssignmentAttachments, downloadAssignmentRubrics, and downloadCourseMaterials contain malicious names', async (t) => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'vsuee-assign-contain-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const targetDir = path.join(root, 'target');
  const client = new MoodleClient({ baseUrl: 'https://elearning.vsu.edu.ph' });

  client.getAssignmentDetails = async () => ({
    id: 55,
    title: '..',
    url: 'https://elearning.vsu.edu.ph/mod/assign/view.php?id=55',
    dueDate: 'Tomorrow',
    status: 'Pending',
    attachments: [
      { name: '../../escape.pdf', url: 'https://elearning.vsu.edu.ph/pluginfile.php/1/a.pdf' },
      { name: '..', url: 'https://elearning.vsu.edu.ph/pluginfile.php/2/b.pdf' },
    ],
    rubricAttachments: [
      { name: '../../rubric.pdf', url: 'https://elearning.vsu.edu.ph/pluginfile.php/3/r.pdf' },
    ],
    rubric: null,
  });

  const recordedDests = [];
  client.downloadResource = async (url, dest) => {
    recordedDests.push(dest);
    return { savedPath: dest, size: 10, skipped: false };
  };

  await client.downloadAssignmentAttachments(55, targetDir);
  assert.equal(recordedDests.length, 2);
  for (const d of recordedDests) {
    const rel = path.relative(targetDir, d);
    assert.ok(rel !== '..' && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel), `Expected ${d} inside ${targetDir}`);
  }

  recordedDests.length = 0;
  await client.downloadAssignmentRubrics(55, targetDir);
  assert.equal(recordedDests.length, 1);
  assert.equal(path.resolve(recordedDests[0]), path.resolve(targetDir));

  client.getCourseContents = async () => ({
    title: '..',
    sections: [
      {
        number: '..',
        name: '../../sec',
        activities: [
          { id: 1, type: 'resource', name: '../../evil.pdf', link: 'https://elearning.vsu.edu.ph/r1' },
          { id: 2, type: 'assign', name: '..', link: 'https://elearning.vsu.edu.ph/a2' },
        ],
      },
    ],
  });
  const courseDests = [];
  client.downloadResource = async (url, dest) => {
    courseDests.push(dest);
    return { savedPath: dest, size: 10, skipped: false };
  };
  client.downloadAssignmentAttachments = async (id, dest) => {
    courseDests.push(dest);
    return { id, files: [] };
  };
  await client.downloadCourseMaterials(12, targetDir, { includeAssignments: true });
  assert.equal(courseDests.length, 2);
  for (const d of courseDests) {
    const rel = path.relative(targetDir, d);
    assert.ok(rel !== '..' && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel), `Expected ${d} inside ${targetDir}`);
  }
});

test('submitAssignment escapes onlineText HTML, isolates submissions.log with 0600, and rejects cross-origin formAction', async (t) => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'vsuee-submit-hardening-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const configDir = path.join(dir, 'isolated-config');
  const client = new MoodleClient({
    baseUrl: 'https://elearning.vsu.edu.ph',
    sessionFile: path.join(configDir, 'session.json'),
  });
  client.sessionCookie = 'synthetic-cookie';

  // 1. Cross-origin form action is rejected before POST
  let postCount = 0;
  client.fetchWithAuth = async (url, options = {}) => {
    if (options.method === 'POST') postCount++;
    return {
      ok: true,
      status: 200,
      text: async () => '<form action="https://evil.example/mod/assign/view.php"><input name="sesskey" value="abc123" /></form>',
    };
  };
  await assert.rejects(
    client.submitAssignment(42, { onlineText: 'hello' }),
    /Refusing to submit assignment form to cross-origin URL/,
  );
  assert.equal(postCount, 0);

  // 2. Same-origin submission escapes HTML in onlineText and logs inside isolated configDir
  let capturedBody = null;
  client.fetchWithAuth = async (url, options = {}) => {
    if (options.method === 'POST') {
      capturedBody = options.body;
      return { ok: true, status: 200, text: async () => 'ok' };
    }
    return {
      ok: true,
      status: 200,
      text: async () => '<form action="/mod/assign/view.php"><input name="sesskey" value="abc123" /></form>',
    };
  };
  client.getAssignmentDetails = async () => ({
    id: 42,
    title: 'Lab 1',
    course: 'CS 101',
    status: 'Draft (not submitted)',
    submittedFiles: [],
  });

  const res = await client.submitAssignment(42, {
    onlineText: '<script>alert("a & b")</script>\nLine 2',
  });
  assert.equal(res.success, true);
  assert.equal(
    capturedBody.get('onlinetext_editor[text]'),
    '<p>&lt;script&gt;alert("a &amp; b")&lt;/script&gt;<br />Line 2</p>',
  );

  const logPath = path.join(configDir, 'submissions.log');
  const logText = await fs.readFile(logPath, 'utf8');
  assert.match(logText, /ASSIGN_ID=42 MODE=draft/);
  if (process.platform !== 'win32') {
    assert.equal((await fs.stat(configDir)).mode & 0o777, 0o700);
    assert.equal((await fs.stat(logPath)).mode & 0o777, 0o600);
  }
});

test('downloadModule folder and assignment attachments do not nest files inside filename.pdf/ directories', async (t) => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'vsuee-isdir-fix-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const client = new MoodleClient({ baseUrl: 'https://elearning.vsu.edu.ph' });

  // 1. Folder module child recursion
  const folderOut = path.join(dir, 'folder_out');
  client.fetchWithAuth = async (url) => {
    if (url.includes('/mod/folder/view.php')) {
      return {
        ok: true,
        status: 200,
        headers: new Headers({ 'content-type': 'text/html' }),
        text: async () => '<span class="fp-filename"><a href="https://elearning.vsu.edu.ph/pluginfile.php/1/mod_folder/content/0/slides.pdf">slides.pdf</a></span>',
      };
    }
    return {
      ok: true,
      status: 200,
      headers: new Headers({ 'content-type': 'application/pdf' }),
      body: new ReadableStream({
        start(c) { c.enqueue(Buffer.from('%PDF-1.4')); c.close(); },
      }),
    };
  };
  await client.downloadModule('folder 10', folderOut);
  const slidesStat = await fs.stat(path.join(folderOut, 'slides.pdf'));
  assert.equal(slidesStat.isFile(), true);

  // 2. Assignment attachments
  const assignOut = path.join(dir, 'assign_out');
  client.getAssignmentDetails = async () => ({
    id: 20,
    title: 'Lab 2',
    attachments: [{ name: 'rubric.pdf', url: 'https://elearning.vsu.edu.ph/pluginfile.php/2/mod_assign/introattachment/0/rubric.pdf' }],
  });
  await client.downloadModule('assign 20', assignOut);
  const rubricStat = await fs.stat(path.join(assignOut, 'rubric.pdf'));
  assert.equal(rubricStat.isFile(), true);
});

test('downloadResource rejects unwrapped HTML pages and handles unencoded % in non-base64 data URIs', async (t) => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'vsuee-unwrap-data-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const client = new MoodleClient({ baseUrl: 'https://elearning.vsu.edu.ph' });

  // 1. Unwrapped embedded link returning HTML login page is rejected (not written as PDF)
  const pdfTarget = path.join(dir, 'slides.pdf');
  client.fetchWithAuth = async (url) => {
    if (url.includes('/mod/resource/view.php')) {
      return {
        ok: true,
        status: 200,
        headers: new Headers({ 'content-type': 'text/html' }),
        text: async () => '<div class="resourceworkaround"><a href="https://elearning.vsu.edu.ph/pluginfile.php/1/mod_resource/content/1/slides.pdf">slides.pdf</a></div>',
      };
    }
    return {
      ok: true,
      status: 200,
      headers: new Headers({ 'content-type': 'text/html; charset=utf-8' }),
      text: async () => '<form action="/login/index.php"><input name="logintoken" value="tok" /></form>',
    };
  };
  await assert.rejects(
    client.downloadResource('https://elearning.vsu.edu.ph/mod/resource/view.php?id=5', pdfTarget, { isFile: true }),
    /Session expired/,
  );
  await assert.rejects(fs.stat(pdfTarget), { code: 'ENOENT' });

  // 2. Non-base64 SVG data URI with literal % does not throw URIError
  const svgOut = path.join(dir, 'diagram.svg');
  const res = await client.downloadResource('data:image/svg+xml,<svg width="100%"></svg>', svgOut, { isFile: true });
  assert.equal(res.skipped, false);
  assert.equal(await fs.readFile(svgOut, 'utf8'), '<svg width="100%"></svg>');
});

test('downloadImagesFromTarget --section extracts images past nested divs and decodes &amp;', async (t) => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'vsuee-sec-img-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const client = new MoodleClient({ baseUrl: 'https://elearning.vsu.edu.ph' });

  const requestedUrls = [];
  client.fetchWithAuth = async (url) => {
    requestedUrls.push(url);
    if (url.includes('/course/view.php')) {
      return {
        ok: true,
        status: 200,
        headers: new Headers({ 'content-type': 'text/html' }),
        text: async () => `
          <ul>
            <li id="section-1">
              <div id="section-1-header" class="left side"></div>
              <div class="content"><img src="https://elearning.vsu.edu.ph/pluginfile.php/1/img.png?a=1&amp;b=2" /></div>
            </li>
            <li id="section-2">
              <div class="content"><img src="https://elearning.vsu.edu.ph/pluginfile.php/2/other.png" /></div>
            </li>
          </ul>
          <footer id="page-footer"><img src="https://elearning.vsu.edu.ph/pluginfile.php/9/footer.png" /></footer>
        `,
      };
    }
    return {
      ok: true,
      status: 200,
      headers: new Headers({ 'content-type': 'image/png' }),
      body: new ReadableStream({
        start(c) { c.enqueue(Buffer.from([0x89, 0x50, 0x4e, 0x47])); c.close(); },
      }),
    };
  };

  const result = await client.downloadImagesFromTarget('course 10', dir, { section: '1' });
  assert.equal(result.totalFound, 1);
  assert.ok(requestedUrls.includes('https://elearning.vsu.edu.ph/pluginfile.php/1/img.png?a=1&b=2'));
  assert.ok(!requestedUrls.some(u => u.includes('other.png') || u.includes('footer.png')));

  // Missing section returns 0 images instead of scraping the entire course
  const missingResult = await client.downloadImagesFromTarget('course 10', dir, { section: '99' });
  assert.equal(missingResult.totalFound, 0);
});

test('iCalendar export preserves native \\n escapes without double-escaping and strips CRLF from UID/URL', async (t) => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'vsuee-ics-escape-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));

  // 1. generateIcsCalendar strips CRLF from UID/URL and escapes bare CR in SUMMARY
  const ics = generateIcsCalendar([{
    uid: 'uid-1\r\nSUMMARY:INJECTED',
    summary: 'Safe Title\rSUMMARY:INJECTED2',
    dtstart: '20260918T090000Z',
    url: 'https://elearning.vsu.edu.ph/mod/assign/view.php?id=1\r\nATTACH:https://evil.example',
  }], { includeAlarms: false });
  assert.doesNotMatch(ics, /\r\nSUMMARY:INJECTED/);
  assert.doesNotMatch(ics, /\rSUMMARY:INJECTED2/);
  assert.doesNotMatch(ics, /\r\nATTACH:https:\/\/evil\.example/);

  // 2. Native Moodle calendar export does not double-escape \n or \\
  const client = new MoodleClient({ baseUrl: 'https://elearning.vsu.edu.ph' });
  client.sesskey = 'k1';
  client.fetchWithAuth = async () => ({
    ok: true,
    status: 200,
    text: async () => [
      'BEGIN:VCALENDAR',
      'VERSION:2.0',
      'BEGIN:VEVENT',
      'UID:native-1@elearning.vsu.edu.ph',
      'SUMMARY:Quiz\\, Part 1',
      'DESCRIPTION:Line 1\\nLine 2\\\\end',
      'DTSTART:20260918T090000Z',
      'DTEND:20260918T100000Z',
      'END:VEVENT',
      'END:VCALENDAR',
    ].join('\r\n'),
  });
  client.getTimeline = async () => [];
  const outIcs = path.join(dir, 'cal.ics');
  await client.exportCalendarIcs(outIcs, { includeAssignments: false });
  const written = await fs.readFile(outIcs, 'utf8');
  assert.match(written, /DESCRIPTION:Line 1\\nLine 2\\\\end/);
  assert.doesNotMatch(written, /DESCRIPTION:Line 1\\\\n/);
});

test('calendar export does not invent dates for undated or unreadable timeline rows', async () => {
  const scratch = await fs.mkdtemp(path.join(os.tmpdir(), 'vsuee-timeline-'));
  try {
    const out = path.join(scratch, 'calendar.ics');
    const client = {
      getTimeline: async () => [
        { id: 7, name: 'Missing timestamp' },
        { id: 8, name: 'Unreadable timestamp', timestart: 'Unknown' },
        { id: 8, name: 'Verified start', timestart: '2026-12-05T04:00:00Z' },
      ],
    };
    const result = await MoodleClient.prototype.exportCalendarIcs.call(client, out, { includeAssignments: false });
    const ics = await fs.readFile(out, 'utf8');
    assert.equal(result.eventCount, 1);
    assert.equal(result.skippedUnresolvedCalendarTimes, 2);
    assert.match(ics, /SUMMARY:Verified start\r\n/);
    assert.match(ics, /DTSTART:20261205T040000Z\r\nDTEND:20261205T050000Z\r\n/);
    assert.doesNotMatch(ics, /Missing timestamp|Unreadable timestamp/);
  } finally {
    await fs.rm(scratch, { recursive: true, force: true });
  }
});

test('calendar export retains valid structured timeline siblings with unreadable timestamps', async () => {
  const scratch = await fs.mkdtemp(path.join(os.tmpdir(), 'vsuee-raw-timeline-'));
  let fallbackCalls = 0;
  try {
    const out = path.join(scratch, 'calendar.ics');
    const client = {
      baseUrl: 'https://moodle.example.invalid',
      getTimeline: MoodleClient.prototype.getTimeline,
      async callAjax(method) {
        assert.equal(method, 'core_calendar_get_action_events_by_timesort');
        return { events: [
          { id: 7, name: 'Missing raw timestamp' },
          { id: 8, name: 'Unreadable raw timestamp', timestart: 'Unknown' },
          { id: 8, name: 'Verified raw start', timestart: String(Date.parse('2026-12-05T04:00:00Z') / 1000) },
        ] };
      },
      async fetchWithAuth() {
        fallbackCalls++;
        return { ok: true, text: async () => '' };
      },
    };
    const result = await MoodleClient.prototype.exportCalendarIcs.call(client, out, { includeAssignments: false });
    assert.equal(fallbackCalls, 0);
    assert.equal(result.skippedUnresolvedCalendarTimes, 2);
    assert.equal(result.eventCount, 1);
    const ics = await fs.readFile(out, 'utf8');
    assert.match(ics, /SUMMARY:Verified raw start\r\n/);
    assert.match(ics, /DTSTART:20261205T040000Z\r\nDTEND:20261205T050000Z\r\n/);
    assert.doesNotMatch(ics, /Missing raw timestamp|Unreadable raw timestamp/);
  } finally {
    await fs.rm(scratch, { recursive: true, force: true });
  }
});

test('calendar export skips timeline rows outside four-digit dates before reserving IDs', async () => {
  const scratch = await fs.mkdtemp(path.join(os.tmpdir(), 'vsuee-calendar-year-'));
  try {
    const out = path.join(scratch, 'calendar.ics');
    const client = {
      baseUrl: 'https://moodle.example.invalid',
      getTimeline: MoodleClient.prototype.getTimeline,
      async callAjax() {
        return { events: [
          { id: 11, name: 'Start outside range', timestart: 253402300800 },
          { id: 12, name: 'End outside range', timestart: 253402297200 },
          { id: 11, name: 'Valid sibling', timestart: 1788753600 },
          { id: 13, name: 'Last representable start', timestart: 253402297199 },
          { id: 14, name: 'Short year', timestart: -30641760000 },
        ] };
      },
      async fetchWithAuth() {
        assert.fail('structured timeline must not fall back');
      },
    };
    const result = await MoodleClient.prototype.exportCalendarIcs.call(client, out, { includeAssignments: false });
    const ics = await fs.readFile(out, 'utf8');
    assert.equal(result.eventCount, 2);
    assert.equal(result.skippedUnresolvedCalendarTimes, 3);
    assert.match(ics, /SUMMARY:Valid sibling\r\n/);
    assert.match(ics, /DTSTART:99991231T225959Z\r\nDTEND:99991231T235959Z\r\n/);
    assert.doesNotMatch(ics, /Start outside range|End outside range|Short year/);
  } finally {
    await fs.rm(scratch, { recursive: true, force: true });
  }
});

test('course download summary distinguishes failed, partial, and empty results', async (t) => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'vsuee-course-result-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  function run(downloadCount, skippedCount, failures, flags = []) {
    const result = {
      course: 'Fictional course', destination: 'fictional', downloadCount, skippedCount,
      errors: Array.from({ length: failures }, () => ({
        module: 'Fictional item', error: 'Synthetic read refused',
      })),
    };
    const setup = [
      "import assert from 'node:assert/strict';",
      "import { MoodleClient } from './lib/moodle-client.mjs';",
      "const forbid = () => assert.fail('Unexpected network or authentication');",
      "globalThis.fetch = forbid;",
      "MoodleClient.prototype.init = async () => {};",
      "MoodleClient.prototype.ensureAuthenticated = forbid;",
      "MoodleClient.prototype.fetchWithAuth = forbid;",
      "MoodleClient.prototype.downloadModule = forbid;",
      "MoodleClient.prototype.downloadCourseMaterials = async id => { assert.equal(id, '71'); return " +
        JSON.stringify(result) + "; };",
      "process.argv = [process.execPath, 'bin/vsuee.mjs', 'download', '71', '--quiet', ...process.argv.slice(1)];",
      "await import('./bin/vsuee.mjs');",
    ].join('\n');
    const output = runVsueeCliFixture(dir, setup, flags);
    assert.equal(output.status, 0, output.stderr);
    assert.equal(output.stderr, '');
    return { stdout: output.stdout, result };
  }
  for (const [saved, existing, failed, status] of [
    [0, 0, 2, 'Download failed'],
    [1, 1, 1, 'Download incomplete'],
    [0, 2, 1, 'Download incomplete'],
    [0, 2, 0, 'Download completed'],
    [0, 0, 0, 'No matching course materials'],
    [2, 0, 0, 'Download completed'],
  ]) {
    const { stdout } = run(saved, existing, failed);
    assert.ok(stdout.includes(status + ' for "Fictional course"'));
    assert.ok(stdout.includes('Downloaded:   ' + saved + ' files'));
    assert.equal(stdout.includes('Saved to:'), saved + existing > 0);
    assert.equal(stdout.includes('Failed items:'), failed > 0);
    if (existing) assert.ok(stdout.includes('Skipped:      ' + existing + ' identical files'));
    if (failed) assert.ok(stdout.includes('Fictional item: Synthetic read refused'));
  }
  const { stdout, result } = run(0, 0, 2, ['--json']);
  assert.deepEqual(JSON.parse(stdout), result);
});

test('course reports preserve failed attachment names without changing explicit results', async (t) => {
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'vsuee-attachment-report-'));
  t.after(async () => fs.rm(tmp, { recursive: true, force: true }));
  const client = new MoodleClient();
  const mockHost = 'https://moodle.invalid';
  client.getCourseContents = async () => ({
    title: 'Fictional course',
    sections: [{
      number: 1,
      name: 'Week 1',
      activities: [{ id: 101, type: 'assign', name: 'Fictional assignment' }],
    }],
  });
  client.getAssignmentDetails = async () => ({
    title: 'Fictional assignment',
    attachments: [
      { name: 'excluded.txt', url: `${mockHost}/excluded.txt` },
      { name: 'rubric.pdf', url: `${mockHost}/rubric.pdf` },
      { name: 'unsafe\nline\u001b.pdf', url: `${mockHost}/unsafe.pdf` },
      { name: 'worked.pdf', url: `${mockHost}/worked.pdf` },
      { url: `${mockHost}/opaque.pdf` },
    ],
  });
  const seen = [];
  client.downloadResource = async (url, dest) => {
    const name = new URL(url).pathname;
    seen.push(name);
    if (name === '/worked.pdf') return { savedPath: dest, size: 12 };
    if (name === '/rubric.pdf' || name === '/unsafe.pdf' || name === '/opaque.pdf') {
      throw new Error('Fictional transport refusal');
    }
    throw new Error('Unexpected fixture request');
  };
  const filter = { typeFilter: 'pdf', concurrency: 2 };
  const report = await client.downloadCourseMaterials(21, tmp, { ...filter, includeAssignments: true });
  const expectedError = 'Fictional transport refusal';
  assert.deepEqual(seen.sort(), ['/opaque.pdf', '/rubric.pdf', '/unsafe.pdf', '/worked.pdf']);
  assert.equal(report.downloadCount, 1);
  assert.equal(report.skippedCount, 0);
  assert.equal(report.items.length, 4);
  assert.equal(report.items.find((item) => !item.error)?.module, 'Fictional assignment (Attachment: worked.pdf)');
  assert.deepEqual(report.errors.map(({ module, error }) => [module, error]), [
    ['Fictional assignment (Attachment: rubric.pdf)', expectedError],
    ['Fictional assignment (Attachment: unsafe line .pdf)', expectedError],
    ['Fictional assignment (Attachment)', expectedError],
  ]);
  seen.length = 0;
  const explicit = await client.downloadAssignmentAttachments(101, path.join(tmp, 'explicit'), filter);
  assert.deepEqual(explicit.errors, [{ error: expectedError }, { error: expectedError }, { error: expectedError }]);
  assert.equal(explicit.files.find((file) => !file.error)?.name, 'worked.pdf');
  assert.deepEqual(seen.sort(), ['/opaque.pdf', '/rubric.pdf', '/unsafe.pdf', '/worked.pdf']);
});

test('image extraction reports failed, partial, empty, and cached outcomes accurately', async (t) => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'vsuee-image-result-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  function run(totalFound, downloadCount, skippedCount, failures, flags = []) {
    const errors = Array.from({ length: failures }, (_, index) => ({
      url: 'https://example.invalid/refused-' + index + '.png',
      error: 'Synthetic image read refused',
    }));
    const result = {
      title: 'Fictional lesson',
      target: 'https://example.invalid/page',
      destination: 'fictional-images',
      totalFound,
      downloadCount,
      skippedCount,
      errors,
      images: [...Array.from({ length: downloadCount + skippedCount }, (_, index) => ({
        url: 'https://example.invalid/image-' + index + '.png',
        path: 'fictional-images/image-' + index + '.png',
        skipped: index >= downloadCount,
      })), ...errors],
    };
    const setup = [
      "import assert from 'node:assert/strict';",
      "import { MoodleClient } from './lib/moodle-client.mjs';",
      "const forbid = () => assert.fail('Unexpected network or authentication');",
      "globalThis.fetch = forbid;",
      "MoodleClient.prototype.init = async () => {};",
      "MoodleClient.prototype.ensureAuthenticated = forbid;",
      "MoodleClient.prototype.fetchWithAuth = forbid;",
      "MoodleClient.prototype.downloadImagesFromTarget = async target => { assert.equal(target, 'page 71'); return " +
        JSON.stringify(result) + "; };",
      "process.argv = [process.execPath, 'bin/vsuee.mjs', 'images', 'page', '71', '--quiet', ...process.argv.slice(1)];",
      "await import('./bin/vsuee.mjs');",
    ].join('\n');
    const output = runVsueeCliFixture(dir, setup, flags);
    assert.equal(output.status, 0, output.stderr);
    assert.equal(output.stderr, '');
    return { stdout: output.stdout, result };
  }

  for (const [found, saved, existing, failed, headline] of [
    [2, 0, 0, 2, 'Image extraction failed'],
    [2, 1, 0, 1, 'Image extraction incomplete'],
    [3, 1, 1, 1, 'Image extraction incomplete'],
    [0, 0, 0, 0, 'No matching images'],
    [2, 0, 2, 0, 'Image extraction completed'],
  ]) {
    const { stdout, result } = run(found, saved, existing, failed);
    assert.ok(stdout.includes(headline + ' for "Fictional lesson"'), stdout);
    assert.match(stdout, new RegExp('Found:\\s+' + found + ' image\\(s\\)'));
    assert.match(stdout, new RegExp('Downloaded:\\s+' + saved + ' new, ' + existing + ' existing'));
    assert.equal(stdout.includes('Saved to:'), saved + existing > 0);
    assert.equal(stdout.includes('Failed items:'), failed > 0);
    const listings = stdout.split('\nDownloaded Images:\n');
    assert.equal(listings.length, saved + existing ? 2 : 1);
    if (saved + existing) {
      const itemLines = listings[1].split('\n').filter((line) => line.startsWith('  • '));
      assert.equal(itemLines.length, saved + existing);
      assert.ok(itemLines.every((line) => !line.includes('refused-')), listings[1]);
      assert.deepEqual(itemLines, Array.from({ length: saved + existing }, (_, index) =>
        '  • image-' + index + '.png' + (index >= saved ? ' (cached)' : '')
      ));
    }
    if (failed) {
      assert.match(stdout, new RegExp('Failed items:\\s+' + failed));
      assert.doesNotMatch(stdout, /refused-\d+\.png|Synthetic image read refused/);
      for (const { url, error } of result.errors) {
        assert.ok(!stdout.includes(url), 'Failed image URL leaked into the summary');
        assert.ok(!stdout.includes(error), 'Failed image detail leaked into the summary');
      }
    }
  }
  const { stdout, result } = run(2, 0, 0, 2, ['--json']);
  assert.deepEqual(JSON.parse(stdout), result);
});

for (const [label, thrown, expected = 'Image transfer failed.'] of [
  ['empty Error', 'new Error("")'],
  ['whitespace Error', 'new Error("  ")'],
  ['null', 'null'],
  ['non-Error string', '"SYNTHETIC_PRIVATE_THROWN_VALUE"'],
  ['plain object', '({message: "SYNTHETIC_PRIVATE_THROWN_VALUE"})'],
  ['native Error with throwing getter', 'Object.defineProperty(new Error(), "message", {get() { throw new Error("SYNTHETIC_PRIVATE_THROWN_VALUE"); }})'],
  ['native Error changes on repeated reads', 'Object.defineProperty(new Error(), "message", {get() { if (++reads > 1) throw new Error("SYNTHETIC_PRIVATE_THROWN_VALUE"); return "Fictional read refused"; }})', 'Fictional read refused'],
  ['cross-realm Error', `runInNewContext("new Error('Fictional read refused')")`, 'Fictional read refused'],
  ['nonempty Error', 'new Error("Fictional read refused")', 'Fictional read refused'],
]) {
  test('image transfer classifies thrown ' + label + ' without losing healthy files', async (t) => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'vsuee-empty-image-failure-'));
    t.after(() => fs.rm(dir, { recursive: true, force: true }));
    const setup = [
      "import assert from 'node:assert/strict';",
      "import { runInNewContext } from 'node:vm';",
      "let reads = 0;",
      "import { MoodleClient } from './lib/moodle-client.mjs';",
      "const forbid = () => assert.fail('Unexpected network or authentication');",
      "globalThis.fetch = forbid;",
      "MoodleClient.prototype.init = async () => {};",
      "MoodleClient.prototype.ensureAuthenticated = forbid;",
      "MoodleClient.prototype.fetchWithAuth = async function (url) {",
      "  assert.equal(new URL(url).pathname, '/mod/page/view.php');",
      "  return { ok: true, text: async () => '<h2>Fictional lesson</h2>' +",
      "    ['healthy.png', 'cached.png', 'private-failed-marker.png'].map(name =>",
      "      '<img src=\"' + this.baseUrl + '/pluginfile.php/71/' + name + '\">').join('') };",
      "};",
      "MoodleClient.prototype.downloadResource = async (url, dest) => {",
      "  const file = new URL(url).pathname.split('/').at(-1);",
      "  if (file === 'private-failed-marker.png') throw " + thrown + ";",
      "  return { savedPath: dest + '/' + file, size: 4, skipped: file === 'cached.png' };",
      "};",
      "process.argv = [process.execPath, 'bin/vsuee.mjs', 'images', 'page', '71', '--quiet', ...process.argv.slice(1)];",
      "await import('./bin/vsuee.mjs');",
    ].join('\n');
    const human = runVsueeCliFixture(dir, setup, []);
    assert.equal(human.status, 0, human.stderr);
    assert.equal(human.stderr, '');
    assert.match(human.stdout, /Image extraction incomplete/);
    assert.match(human.stdout, /Found:\s+3 image\(s\)/);
    assert.match(human.stdout, /Downloaded:\s+1 new, 1 existing/);
    assert.match(human.stdout, /Failed items:\s+1/);
    assert.deepEqual(human.stdout.split('\n').filter(line => line.startsWith('  • ')),
      ['  • healthy.png', '  • cached.png (cached)']);
    assert.doesNotMatch(human.stdout, /private-failed-marker|SYNTHETIC_PRIVATE_THROWN_VALUE|Fictional read refused/);
    const json = runVsueeCliFixture(dir, setup, ['--json']);
    assert.equal(json.status, 0, json.stderr);
    assert.equal(json.stderr, '');
    const result = JSON.parse(json.stdout);
    assert.deepEqual(Object.keys(result).sort(),
      ['destination', 'downloadCount', 'errors', 'images', 'skippedCount', 'target', 'title', 'totalFound']);
    assert.deepEqual([result.totalFound, result.downloadCount, result.skippedCount], [3, 1, 1]);
    assert.equal(result.errors.length, 1);
    const [failure] = result.errors;
    assert.deepEqual(Object.keys(failure).sort(), ['alt', 'error', 'url']);
    assert.match(failure.url, /private-failed-marker\.png$/);
    assert.equal(failure.error, expected);
    assert.deepEqual(result.images.find(item => item.url === failure.url), failure);
  });
}

for (const command of ['assign', 'submission']) {
  for (const kind of ['rubric', 'submission']) {
    test(command + ' --download-' + kind + ' reports transfer outcomes without exposing errors', async (t) => {
      const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'vsuee-assignment-transfer-'));
      t.after(() => fs.rm(dir, { recursive: true, force: true }));
      const title = kind === 'rubric' ? 'Rubric' : 'Submission';
      const failure = { error: 'https://fixture.invalid/private/SYNTHETIC_DO_NOT_ECHO_83' };
      const fresh = { name: 'Lesson.pdf', savedPath: 'fictional/Lesson.pdf', skipped: false };
      const cached = { name: 'Notes.pdf', savedPath: 'fictional/Notes.pdf', skipped: true };
      const criteria = 'fictional/rubric_criteria.md';

      function run(files, rubricMarkdownPath = null, flags = []) {
        const result = {
          assignmentId: '71',
          title: 'Fictional assignment',
          destination: 'fictional',
          count: files.filter((file) => !file.error && !file.skipped).length + (rubricMarkdownPath ? 1 : 0),
          ...(kind === 'rubric' ? { downloadedFiles: files, rubricMarkdownPath } : { files }),
        };
        const setup = [
          "import assert from 'node:assert/strict';",
          "import { MoodleClient } from './lib/moodle-client.mjs';",
          "const forbid = () => assert.fail('Unexpected network, auth, or download');",
          "globalThis.fetch = forbid;",
          "MoodleClient.prototype.init = async () => {};",
          "MoodleClient.prototype.ensureAuthenticated = forbid;",
          "MoodleClient.prototype.fetchWithAuth = forbid;",
          "MoodleClient.prototype.downloadResource = forbid;",
          "MoodleClient.prototype.getAssignmentDetails = forbid;",
          "MoodleClient.prototype.getSubmissionStatus = " + (command === 'submission'
            ? "async id => { assert.equal(id, '71'); return { title: 'Fictional assignment' }; };"
            : "forbid;"),
          "MoodleClient.prototype.downloadAssignmentRubrics = forbid;",
          "MoodleClient.prototype.downloadSubmissionFiles = forbid;",
          "MoodleClient.prototype." + (kind === 'rubric' ? 'downloadAssignmentRubrics' : 'downloadSubmissionFiles') +
            " = async id => { assert.equal(id, '71'); return " + JSON.stringify(result) + "; };",
          "process.argv = [process.execPath, 'bin/vsuee.mjs', ..." +
            JSON.stringify([command, '71', '--download-' + kind, '--quiet']) + ", ...process.argv.slice(1)];",
          "await import('./bin/vsuee.mjs');",
        ].join('\n');
        const output = runVsueeCliFixture(dir, setup, flags);
        assert.equal(output.status, 0, output.stderr);
        assert.equal(output.stderr, '');
        return { stdout: output.stdout, result };
      }

      const failed = run([failure]).stdout;
      assert.ok(failed.includes(title + ' download failed'), failed);
      assert.match(failed, /Failed files:\s+1\b/);
      assert.doesNotMatch(failed, /Saved to:|undefined|SYNTHETIC_DO_NOT_ECHO_83|Rubric Files & Criteria Saved|Submitted Files Downloaded/);

      const partial = kind === 'rubric' ? run([failure], criteria).stdout : run([fresh, failure]).stdout;
      assert.ok(partial.includes(title + ' download incomplete'), partial);
      assert.match(partial, /Failed files:\s+1\b/);
      assert.match(partial, /Saved to:\s+fictional\b/);
      assert.ok(partial.includes(kind === 'rubric' ? criteria : fresh.savedPath), partial);
      assert.doesNotMatch(partial, /undefined|SYNTHETIC_DO_NOT_ECHO_83/);

      const existing = run([cached]).stdout;
      assert.match(existing, /Saved to:\s+fictional\b/);
      assert.ok(existing.includes(cached.savedPath) && existing.includes('[existing]'), existing);
      assert.match(existing, /Existing:\s+1 file\(s\)/);
      assert.doesNotMatch(existing, /Submitted Files Downloaded: 0/);
      if (kind === 'rubric') {
        assert.match(existing, /Rubric files available/);
        assert.doesNotMatch(existing, /criteria/i);
        const criteriaOnly = run([], criteria).stdout;
        assert.match(criteriaOnly, /Rubric download complete/);
        assert.ok(criteriaOnly.includes(criteria), criteriaOnly);
        assert.doesNotMatch(criteriaOnly, /Rubric Files & Criteria|Failed files:/);
      }
      assert.doesNotMatch(existing, /Failed files:| download failed| download incomplete|undefined/);

      const empty = run([]).stdout;
      assert.match(empty, kind === 'rubric' ? /No rubric attachments or grading criteria found/ : /No student submitted files found/);
      assert.doesNotMatch(empty, /Saved to:|Failed files:|undefined/);

      const { stdout, result } = run([failure], null, ['--json']);
      assert.deepEqual(JSON.parse(stdout), result);
    });
  }
}

test('deep image scan counts failed selected lessons without changing download results', async (t) => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'vsuee-deep-img-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const base = 'https://fixture.invalid';
  const client = new MoodleClient({ baseUrl: base });
  const lesson = (id) => base + '/mod/page/view.php?id=' + id;
  const image = base + '/pluginfile.php/75/healthy.png';
  const downloads = [];
  const requested = [];
  let healthyOnly = false;
  let rejectInventory = false;
  let rootLogin = false;
  client.getCourseContents = async (id) => {
    assert.equal(id, '71');
    if (rejectInventory) throw new Error('Synthetic inventory failure');
    const selected = healthyOnly ? [75] : [72, 73, 74, 75];
    return {
      sections: [
        { number: 1, activities: selected.map((id) => ({ type: 'page', name: 'Fictional lesson ' + id, link: lesson(id) })) },
        { number: 2, activities: [{ type: 'page', name: 'Excluded fixture', link: lesson(76) }] },
      ],
    };
  };
  client.fetchWithAuth = async (url) => {
    requested.push(url);
    if (url === base + '/course/view.php?id=71') {
      return { ok: true, text: async () => rootLogin ? '<input name="logintoken">' : '<h2>Fictional course</h2><div id="section-1">No overview images</div>' };
    }
    if (url === lesson(72)) throw new Error('Synthetic child fetch failed');
    if (url === lesson(73)) return { ok: false, status: 503 };
    if (url === lesson(74)) return { ok: true, text: async () => '<input name="logintoken"><img src="' + base + '/pluginfile.php/74/forbidden.png">' };
    if (url === lesson(75)) return { ok: true, text: async () => healthyOnly ? '<p>Genuinely empty.</p>' : '<img src="' + image + '">' };
    assert.fail('Unexpected request: ' + url);
  };
  client.downloadResource = async (url) => {
    assert.equal(url, image);
    downloads.push(url);
    return { savedPath: path.join(dir, 'healthy.png'), size: 12 };
  };
  const counts = [];
  const options = { deep: true, section: '1' };
  const hooks = { onDiscoveryFailureCount: (count) => counts.push(count) };

  const mixed = await client.downloadImagesFromTarget('course 71', dir, options, hooks);
  assert.deepEqual(counts, [3]);
  assert.deepEqual(requested, [base + '/course/view.php?id=71', ...[72, 73, 74, 75].map(lesson)]);
  assert.deepEqual(downloads, [image]);
  assert.equal(mixed.totalFound, 1);
  assert.equal(mixed.downloadCount, 1);
  assert.equal(mixed.skippedCount, 0);
  assert.deepEqual(mixed.errors, []);
  assert.deepEqual(Object.keys(mixed).sort(), ['destination', 'downloadCount', 'errors', 'images', 'skippedCount', 'target', 'title', 'totalFound']);
  assert.deepEqual(await client.downloadImagesFromTarget('course 71', dir, options), mixed);
  assert.deepEqual(counts, [3]);

  healthyOnly = true;
  const empty = await client.downloadImagesFromTarget('course 71', dir, options, hooks);
  assert.equal(empty.totalFound, 0);
  assert.deepEqual(empty.errors, []);
  assert.deepEqual(counts, [3]);

  rejectInventory = true;
  const absentInventory = await client.downloadImagesFromTarget('course 71', dir, options, hooks);
  assert.equal(absentInventory.totalFound, 0);
  assert.deepEqual(absentInventory.errors, []);
  assert.deepEqual(counts, [3, 1]);

  rootLogin = true;
  await assert.rejects(client.downloadImagesFromTarget('course 71', dir, options, hooks), /Session expired/);
  assert.deepEqual(counts, [3, 1]);
});


test('forum image scan counts unavailable discussions only once per selected link', async (t) => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'vsuee-forum-img-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const base = 'https://fixture.invalid';
  const client = new MoodleClient({ baseUrl: base });
  const forum = base + '/mod/forum/view.php?id=71';
  const thread = (id) => base + '/mod/forum/discuss.php?d=' + id;
  const requests = [];
  client.fetchWithAuth = async (url) => {
    requests.push(url);
    if (url === forum) {
      return { ok: true, text: async () => [72, 72, 73].map((id) => '<a href="/mod/forum/discuss.php?d=' + id + '">Fictional thread</a>').join('') };
    }
    if (url === thread(72)) return { ok: true, text: async () => '<input name="logintoken"><img src="' + base + '/pluginfile.php/72/forbidden.png">' };
    if (url === thread(73)) return { ok: true, text: async () => '<p>Genuinely empty.</p>' };
    assert.fail('Unexpected request: ' + url);
  };
  client.downloadResource = async () => assert.fail('No image should download');
  const counts = [];
  const result = await client.downloadImagesFromTarget('forum 71', dir, {}, { onDiscoveryFailureCount: (count) => counts.push(count) });
  assert.deepEqual(requests, [forum, thread(72), thread(73)]);
  assert.deepEqual(counts, [1]);
  assert.equal(result.totalFound, 0);
  assert.deepEqual(result.errors, []);
});

test('images reports incomplete discovery without changing downloads or JSON', async (t) => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'vsuee-image-discovery-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const target = 'https://fixture.invalid/course/view.php?id=71';
  const saved = { url: 'https://fixture.invalid/diagram.png', path: 'fictional/diagram.png', skipped: false };
  function run(images, count, flags = [], errors = []) {
    const result = {
      title: 'Fictional course', target, destination: 'fictional',
      totalFound: images.length + errors.length, downloadCount: images.length, skippedCount: 0,
      errors, images: [...images, ...errors],
    };
    const setup = [
      "import assert from 'node:assert/strict';",
      "import { MoodleClient } from './lib/moodle-client.mjs';",
      "const forbid = () => assert.fail('Unexpected network or authentication');",
      "globalThis.fetch = forbid;",
      "MoodleClient.prototype.init = async () => {};",
      "MoodleClient.prototype.ensureAuthenticated = forbid;",
      "MoodleClient.prototype.fetchWithAuth = forbid;",
      "MoodleClient.prototype.downloadImagesFromTarget = async (target, dest, options, hooks) => {",
      "  assert.equal(target, 'course 71'); assert.equal(options.deep, true);",
      "  if (" + count + ") hooks?.onDiscoveryFailureCount?.(" + count + ");",
      "  return " + JSON.stringify(result) + ";",
      "};",
      "process.argv = [process.execPath, 'bin/vsuee.mjs', 'images', 'course', '71', '--deep', '--quiet', ...process.argv.slice(1)];",
      "await import('./bin/vsuee.mjs');",
    ].join('\n');
    const output = runVsueeCliFixture(dir, setup, flags);
    assert.equal(output.status, 0, output.stderr);
    assert.equal(output.stderr, '');
    return { stdout: output.stdout, result };
  }

  const unavailable = run([], 1).stdout;
  assert.match(unavailable, /Image scan incomplete for "Fictional course"/);
  assert.match(unavailable, /Scan steps not completed:\s+1/);
  assert.doesNotMatch(unavailable, /No matching images|Saved to:/);
  const partial = run([saved], 2).stdout;
  assert.match(partial, /Image scan incomplete for "Fictional course"/);
  assert.match(partial, /Scan steps not completed:\s+2/);
  assert.match(partial, /Downloaded:\s+1 new, 0 existing/);
  assert.match(partial, /diagram\.png/);
  const transferError = {
    url: 'https://fixture.invalid/FAILED_IMAGE_LOCATION',
    error: 'FIXTURE_TRANSFER_DETAIL',
  };
  const mixed = run([saved], 2, [], [transferError]).stdout;
  assert.match(mixed, /Image extraction incomplete for "Fictional course"/);
  assert.match(mixed, /Scan steps not completed:\s+2/);
  assert.match(mixed, /Failed items:\s+1/);
  assert.match(mixed, /Downloaded:\s+1 new, 0 existing/);
  assert.doesNotMatch(mixed, /FAILED_IMAGE_LOCATION|FIXTURE_TRANSFER_DETAIL/);
  const mixedItems = mixed.split('\n').filter((line) => line.startsWith('  • '));
  assert.deepEqual(mixedItems, ['  • diagram.png']);
  const mixedJson = run([saved], 2, ['--json'], [transferError]);
  assert.deepEqual(JSON.parse(mixedJson.stdout), mixedJson.result);

  const empty = run([], 0).stdout;
  assert.match(empty, /No matching images for "Fictional course"/);
  assert.doesNotMatch(empty, /Scan steps not completed/);
  const { stdout, result } = run([saved], 1, ['--json']);
  assert.deepEqual(JSON.parse(stdout), result);
});

test('images explains deep scan scope for pasted URLs without changing the target', async (t) => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'vsuee-image-url-scope-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const root = 'https://fixture.invalid/course/view.php?id=71';
  const partialUrl = '/course/view.php?id=71';
  const result = {
    title: 'Fictional course', target: root, destination: 'fictional',
    totalFound: 0, downloadCount: 0, skippedCount: 0, errors: [], images: [],
  };

  function run(parts, expectedTarget, flags = ['--deep']) {
    const setup = [
      "import assert from 'node:assert/strict';",
      "import { MoodleClient } from './lib/moodle-client.mjs';",
      "const forbid = () => assert.fail('Unexpected network or authentication');",
      "globalThis.fetch = forbid;",
      "MoodleClient.prototype.init = async () => {};",
      "MoodleClient.prototype.ensureAuthenticated = forbid;",
      "MoodleClient.prototype.fetchWithAuth = forbid;",
      "MoodleClient.prototype.downloadImagesFromTarget = async (target, dest, options) => {",
      "  assert.equal(target, " + JSON.stringify(expectedTarget) + ");",
      "  assert.equal(options.deep, " + flags.includes('--deep') + ");",
      "  return " + JSON.stringify(result) + ";",
      "};",
      "process.argv = [process.execPath, 'bin/vsuee.mjs', 'images', ..." +
        JSON.stringify(parts) + ", ...process.argv.slice(1)];",
      "await import('./bin/vsuee.mjs');",
    ].join('\n');
    const output = runVsueeCliFixture(dir, setup, flags);
    assert.equal(output.status, 0, output.stderr);
    assert.equal(output.stderr, '');
    return output.stdout;
  }

  const hint = 'A pasted URL scans one page. Use a course ID or "course <id>" to scan child lessons.';
  for (const url of [root, partialUrl, `  ${root}  `]) {
    const stdout = run([url], url);
    assert.ok(stdout.includes(hint), stdout);
    assert.doesNotMatch(stdout, /deep scan enabled/i);
  }
  assert.ok(!run(['course', '71'], 'course 71').includes(hint));
  assert.ok(!run(['71'], '71').includes(hint));
  assert.ok(!run([root], root, []).includes(hint));
  assert.deepEqual(JSON.parse(run([root], root, ['--deep', '--json'])), result);
});

test('folder archive uses the effective folder URL and preserves the same ZIP bytes', async (t) => {
  const baseUrl = 'https://fixture.invalid/moodle';
  const requested = baseUrl + '/mod/folder/view.php?id=101';
  const moved = baseUrl + '/fixtures/folder/view.php?id=101';
  const originalZip = baseUrl + '/mod/folder/download_folder.php?id=101';
  const movedZip = baseUrl + '/fixtures/folder/download_folder.php?id=101&forceview=1';
  const archive = Buffer.alloc(22);
  archive.writeUInt32LE(0x06054b50); // Synthetic empty ZIP end-of-central-directory record.

  const cases = [
    { name: 'absolute link control', href: originalZip, expected: originalZip },
    { name: 'scheme-relative HTTPS control', href: originalZip.slice('https:'.length), expected: originalZip },
    { name: 'root-relative link on a subpath install', href: '/moodle/mod/folder/download_folder.php?id=101', expected: originalZip },
    { name: 'bare form action uses the final folder directory', href: 'download_folder.php?id=101&amp;forceview=1', form: true, finalUrl: moved, expected: movedZip },
    { name: 'bare link with empty Response.url falls back to requested directory', href: 'download_folder.php?id=101', expected: originalZip },
    { name: 'relative archive after foreign HTML redirect fails before archive fetch', href: './download_folder.php?id=101', finalUrl: 'https://different.invalid/folder/view.php?id=101', error: /cross-origin redirect/ },
    { name: 'same-origin sign-in HTML is not saved as ZIP', href: originalZip, expected: originalZip, login: true, error: /HTML page|session|authentication/i },
  ];

  for (const entry of cases) {
    await t.test(entry.name, async () => {
      const destination = await fs.mkdtemp(path.join(os.tmpdir(), 'vsuee-folder-archive-'));
      try {
        const client = new MoodleClient({ baseUrl });
        const requests = [];
        client.fetchWithAuth = async (url, options) => {
          requests.push(url);
          assert.equal(options.redirect, 'follow');
          if (requests.length === 1) {
            assert.equal(url, requested);
            const link = entry.form ? `<form action="${entry.href}"></form>` : `<a href="${entry.href}">ZIP</a>`;
            const response = new Response(link, { headers: { 'content-type': 'text/html' } });
            if (entry.finalUrl) Object.defineProperty(response, 'url', { value: entry.finalUrl });
            return response;
          }

          assert.equal(requests.length, 2);
          assert.equal(url, entry.expected);
          return entry.login
            ? new Response('<form action="/login/index.php"><input name="username"><input name="password"></form>', {
                headers: { 'content-type': 'text/html' },
              })
            : new Response(archive, {
                headers: {
                  'content-type': 'application/zip',
                  'content-disposition': 'attachment; filename="materials.zip"',
                  'content-length': String(archive.length),
                },
              });
        };

        if (entry.error) {
          await assert.rejects(client.downloadModule('folder 101', destination), entry.error);
          assert.deepEqual(await fs.readdir(destination), []);
        } else {
          const result = await client.downloadModule('folder 101', destination);
          assert.equal(result.type, 'folder');
          assert.equal(result.name, 'materials.zip');
          assert.equal(result.size, archive.length);
          assert.deepEqual(await fs.readdir(destination), ['materials.zip']);
          assert.deepEqual(await fs.readFile(result.savedPath), archive);
        }
        assert.deepEqual(requests, entry.expected ? [requested, entry.expected] : [requested]);
      } finally {
        await fs.rm(destination, { recursive: true, force: true });
      }
    });
  }
});

test('calendar export keeps fresh and replaced files owner-only on POSIX', {
  skip: process.platform === 'win32',
}, async (t) => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'vsuee-calendar-mode-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const output = path.join(dir, 'calendar.ics');
  const client = new MoodleClient();
  client.getAssignments = async () => [];

  for (const name of ['Initial fixture', 'Updated fixture']) {
    client.getTimeline = async () => [{ id: 42, name, timestart: '2030-06-17T04:00:00Z' }];
    await client.exportCalendarIcs(output);
    assert.equal((await fs.stat(output)).mode & 0o777, 0o600, name);
    assert.deepEqual((await fs.readFile(output, 'utf8')).split('\r\n').filter(line => line.startsWith('SUMMARY:')), [`SUMMARY:${name}`], name);
  }
});

for (const initial of ['fresh', 'existing']) {
  test(`explicit empty calendar period preserves the ${initial} destination`, async (t) => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'vsuee-explicit-empty-'));
    t.after(() => fs.rm(dir, { recursive: true, force: true }));
    const client = new MoodleClient({ baseUrl: 'https://fixture.invalid' });
    client.getTimeline = async () => [];
    client.getAssignments = async () => [];
    const parent = initial === 'fresh' ? path.join(dir, 'new-folder') : dir;
    const dest = path.join(parent, 'calendar.ics');
    const prior = Buffer.from('fictional previous calendar bytes');
    if (initial === 'existing') await fs.writeFile(dest, prior);

    await assert.rejects(client.exportCalendarIcs(dest, { period: 'monthnow' }),
      /No exportable events were found.*not written/);
    if (initial === 'existing') assert.deepEqual(await fs.readFile(dest), prior);
    else await assert.rejects(fs.stat(parent), { code: 'ENOENT' });
  });
}

test('explicit populated native calendar still writes a calendar component', async (t) => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'vsuee-explicit-populated-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const nativeRequests = [];
  const client = calendarDiagnosticClient({ nativeBody: diagnosticGoodCalendar, nativeRequests });
  const dest = path.join(dir, 'calendar.ics');

  const receipt = await client.exportCalendarIcs(dest, { period: 'monthnow' });
  assert.equal(receipt.eventCount, 1);
  const content = await fs.readFile(dest, 'utf8');
  assert.match(content, /BEGIN:VEVENT/);
  assert.match(content, /SUMMARY:Native sample/);
  assert.deepEqual(nativeRequests, ['monthnow']);
});

const emptyCalendarPrivateMarker = 'FICTIONAL_PRIVATE_DETAIL';
const emptyCalendarFailure = () => { throw new Error(emptyCalendarPrivateMarker); };
for (const [scenario, overrides, expected] of [
  ['native HTTP error', { sesskey: 'fictional', fetchWithAuth: async () => ({ ok: false }) }, /^Some calendar data could not be read\./],
  ['native exception', { sesskey: 'fictional', fetchWithAuth: emptyCalendarFailure }, /^Some calendar data could not be read\./],
  ['timeline exception', { getTimeline: async () => emptyCalendarFailure() }, /^Some calendar data could not be read\./],
  ['assignment exception', { getAssignments: async () => emptyCalendarFailure() }, /^Some calendar data could not be read\./],
  ['malformed native data', { sesskey: 'fictional', fetchWithAuth: async () => ({ ok: true, text: async () => 'BEGIN:VCALENDAR\r\n' }) }, /^Some calendar data could not be read\./],
  ['unreadable assignment date', { getAssignments: async () => [{ duedate: 'unreadable' }] }, /Assignments with unreadable due dates were skipped\./],
  ['unresolved timeline date', { getTimeline: async () => [{ id: 1, timestart: 'unreadable' }] }, /Calendar events with unresolved times were skipped\./],
]) {
  test('explicit calendar gives a safe no-write reason for ' + scenario, async (t) => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'vsuee-calendar-diagnostic-'));
    t.after(() => fs.rm(dir, { recursive: true, force: true }));
    const dest = path.join(dir, 'prior.ics');
    const prior = Buffer.from('fictional existing calendar');
    await fs.writeFile(dest, prior);
    const client = { getTimeline: async () => [], getAssignments: async () => [], ...overrides };
    await assert.rejects(MoodleClient.prototype.exportCalendarIcs.call(client, dest, { period: 'monthnow' }), (error) => {
      assert.match(error.message, expected);
      assert.match(error.message, /The export was not written\./);
      assert.doesNotMatch(error.message, new RegExp(emptyCalendarPrivateMarker));
      return true;
    });
    assert.deepEqual(await fs.readFile(dest), prior);
  });
}

test('default calendar still exports one good fallback event after a failed read', async (t) => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'vsuee-calendar-fallback-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const dest = path.join(dir, 'good.ics');
  const client = {
    sesskey: 'fictional',
    fetchWithAuth: async () => emptyCalendarFailure(),
    getTimeline: async () => [{ id: 81, name: 'Fictional retained event', timestart: '2026-12-12T04:00:00Z' }],
    getAssignments: async () => [],
  };
  const receipt = await MoodleClient.prototype.exportCalendarIcs.call(client, dest, { period: 'recentupcoming' });
  assert.equal(receipt.eventCount, 1);
  assert.deepEqual((await fs.readFile(dest, 'utf8')).split(/\r?\n/).filter((line) => line.startsWith('SUMMARY:')),
    ['SUMMARY:Fictional retained event']);
});

const diagnosticEmptyCalendar = 'BEGIN:VCALENDAR\r\nVERSION:2.0\r\nEND:VCALENDAR\r\n';
const diagnosticGoodCalendar = diagnosticEmptyCalendar.replace('END:VCALENDAR',
  ['BEGIN:VEVENT', 'UID:fictional@example.invalid', 'DTSTAMP:20261210T000000Z',
    'DTSTART:20261212T040000Z', 'SUMMARY:Native sample', 'END:VEVENT', 'END:VCALENDAR'].join('\r\n'));
const diagnosticGoodAssignment = '<table><tr><td>Topic</td><td><a href="/mod/assign/view.php?id=21">Surviving task</a></td><td>2026-12-12T04:00:00Z</td></tr></table>';

function calendarDiagnosticClient({
  nativeBody, failedTimeline, failedCatalog, courses = [],
  assignments = {}, assignmentRedirects = {}, nativeRequests = [], dashboardBody = '<html>Courses</html>',
  timelineBody = '<html>Upcoming</html>', timelineRows = [], ajaxTimelineMode, ajaxCourseMode,
} = {}) {
  const client = new MoodleClient({ baseUrl: 'https://fixture.invalid' });
  if (nativeBody !== undefined) client.sesskey = 'fictional-session';
  client.callAjax = async (method) => {
    if (method === 'core_calendar_get_action_events_by_timesort' && !failedTimeline && ajaxTimelineMode !== 'throw') {
      return ajaxTimelineMode === 'malformed' ? { other: true } : { events: timelineRows };
    }
    if (method === 'core_course_get_enrolled_courses_by_timeline_classification' && !failedCatalog && ajaxCourseMode !== 'throw') {
      return ajaxCourseMode === 'malformed' ? { other: true } : { courses };
    }
    throw new Error('FICTIONAL_PRIVATE_DETAIL');
  };
  client.fetchWithAuth = async (input, init) => {
    const u = new URL(input);
    const response = (ok, body = '', url = u.href) => ({ ok, url, text: async () => body });
    if (u.pathname === '/calendar/export.php') {
      nativeRequests.push(new URLSearchParams(init.body).get('period[timeperiod]'));
      return response(true, nativeBody);
    }
    if (u.pathname === '/calendar/view.php') return response(!failedTimeline, timelineBody);
    if (u.pathname === '/my/') return response(!failedCatalog, dashboardBody);
    if (u.pathname === '/mod/assign/index.php') {
      const spec = assignments[u.searchParams.get('id')];
      if (spec === 'reject') throw new Error('FICTIONAL_PRIVATE_DETAIL');
      return response(spec !== '503', spec ?? '', assignmentRedirects[u.searchParams.get('id')] ?? u.href);
    }
    throw new Error('Unexpected fixture path');
  };
  return client;
}

test('invalid textual assignment date leaves the valid same-ID leap-day event available', async (t) => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'vsuee-calendar-civil-day-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const dest = path.join(dir, 'out.ics');
  const body = diagnosticGoodAssignment
    .replace('2026-12-12T04:00:00Z', 'Friday, 30 February 2026, 5:00 PM')
    .replace('</table>', diagnosticGoodAssignment.replace('<table>', '')
      .replace('2026-12-12T04:00:00Z', '29 February 2024, 10:00 AM GMT'));
  const client = calendarDiagnosticClient({ assignments: { 2: body } });
  const result = await client.exportCalendarIcs(dest, { period: 'recentupcoming', courseId: 2 });
  const lines = (await fs.readFile(dest, 'utf8')).split(/\r?\n/);
  assert.equal(result.eventCount, 1);
  assert.deepEqual(lines.filter((line) => line.startsWith('DTSTART:')), ['DTSTART:20240229T100000Z']);
});

test('default calendar retains valid source day when an offset crosses UTC midnight', async (t) => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'vsuee-calendar-date-offset-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const dest = path.join(dir, 'out.ics');
  const body = diagnosticGoodAssignment.replace('2026-12-12T04:00:00Z', '2026-02-28T23:00:00-02:00');
  const client = calendarDiagnosticClient({ assignments: { 2: body } });
  const result = await client.exportCalendarIcs(dest, { period: 'recentupcoming', courseId: 2 });
  const lines = (await fs.readFile(dest, 'utf8')).split(/\r?\n/);
  assert.equal(result.eventCount, 1);
  assert.deepEqual(lines.filter((line) => line.startsWith('DTSTART:')), ['DTSTART:20260301T010000Z']);
});

for (const [label, raw] of [
  ['day-first', '30 February, 12:00 PM'],
  ['weekday-prefixed', 'Monday, 30 February, 12:00 PM'],
  ['weekday without comma', 'Sunday 29 February 2026, 11:59 PM'],
  ['month-first', 'February 30, 12:00 PM'],
  ['yearless September abbreviation', 'Sept 31, 11:59 PM'],
  ['explicit September abbreviation', 'Friday, 31 Sept 2026, 11:59 PM'],
  ['alternate Tuesday spelling', 'Tues, 31 September 2026, 11:59 PM GMT'],
  ['dotted alternate Tuesday spelling', 'Tues., 31 September 2026, 11:59 PM GMT'],
]) {
  test('yearless Moodle date must be a real day: ' + label, async (t) => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'vsuee-calendar-yearless-'));
    t.after(() => fs.rm(dir, { recursive: true, force: true }));
    const prior = Buffer.from('fictional saved calendar');
    const dest = path.join(dir, 'prior.ics');
    await fs.writeFile(dest, prior);
    const body = diagnosticGoodAssignment.replace('2026-12-12T04:00:00Z', raw);
    const client = calendarDiagnosticClient({ assignments: { 2: body } });
    await assert.rejects(client.exportCalendarIcs(dest, { period: 'monthnow', courseId: 2 }),
      /Assignments with unreadable due dates were skipped/);
    assert.deepEqual(await fs.readFile(dest), prior);
  });
}

test('yearless Moodle date retains the valid same-ID deadline', async (t) => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'vsuee-calendar-yearless-positive-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const dest = path.join(dir, 'out.ics');
  const body = diagnosticGoodAssignment
    .replace('2026-12-12T04:00:00Z', '30 February, 12:00 PM')
    .replace('</table>', diagnosticGoodAssignment.replace('<table>', '')
      .replace('2026-12-12T04:00:00Z', '7 September, 12:00 PM GMT'));
  const client = calendarDiagnosticClient({ assignments: { 2: body } });
  const result = await client.exportCalendarIcs(dest, { period: 'recentupcoming', courseId: 2 });
  const lines = (await fs.readFile(dest, 'utf8')).split(/\r?\n/);
  assert.equal(result.eventCount, 1);
  const starts = lines.filter((line) => line.startsWith('DTSTART:'));
  assert.equal(starts.length, 1);
  assert.match(starts[0], /^DTSTART:\d{4}0907T120000Z$/);
});

for (const [label, value, suffix] of [
  ['fixture abbreviation', 'Sept 10', '0910T000000Z'],
  ['month-first and no year', 'September 7, 12:00 GMT', '0907T120000Z'],
]) {
  test('month-first Moodle date keeps the inferred current year: ' + label, async (t) => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'vsuee-calendar-current-year-'));
    t.after(() => fs.rm(dir, { recursive: true, force: true }));
    const dest = path.join(dir, 'out.ics');
    const body = diagnosticGoodAssignment.replace('2026-12-12T04:00:00Z', value === 'Sept 10' ? value + ' GMT' : value);
    const client = calendarDiagnosticClient({ assignments: { 2: body } });
    const result = await client.exportCalendarIcs(dest, { period: 'recentupcoming', courseId: 2 });
    assert.equal(result.eventCount, 1);
    const lines = (await fs.readFile(dest, 'utf8')).split(/\r?\n/);
    assert.deepEqual(lines.filter((line) => line.startsWith('DTSTART:')), [
      'DTSTART:' + String(new Date().getFullYear()) + suffix,
    ]);
  });
}

for (const [value, expected] of [
  ['10 September, 2024, 11:59 PM GMT', 'DTSTART:20240910T235900Z'],
  ['29 February, 2024, 12:00 PM GMT', 'DTSTART:20240229T120000Z'],
  ['Tues, 10 September,2024, 11:59 PM GMT', 'DTSTART:20240910T235900Z'],
  ['Thurs, 29 February,2024, 12:00 PM GMT', 'DTSTART:20240229T120000Z'],
  ['Tues, September 10,2024, 11:59 PM GMT', 'DTSTART:20240910T235900Z'],
  ['10 September, 2024 , 11:59 PM GMT', 'DTSTART:20240910T235900Z'],
  ['29 February, 2024&nbsp;, 12:00 PM GMT', 'DTSTART:20240229T120000Z'],
  ['Tues , September 10, 2024 , 11:59 PM GMT', 'DTSTART:20240910T235900Z'],
]) {
  test('Moodle month-comma-year preserves the explicit year: ' + value, async (t) => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'vsuee-calendar-explicit-year-'));
    t.after(() => fs.rm(dir, { recursive: true, force: true }));
    const dest = path.join(dir, 'out.ics');
    const body = diagnosticGoodAssignment.replace('2026-12-12T04:00:00Z', value);
    const client = calendarDiagnosticClient({ assignments: { 2: body } });
    const result = await client.exportCalendarIcs(dest, { period: 'recentupcoming', courseId: 2 });
    assert.equal(result.eventCount, 1);
    const lines = (await fs.readFile(dest, 'utf8')).split(/\r?\n/);
    assert.deepEqual(lines.filter((line) => line.startsWith('DTSTART:')), [expected]);
  });
}

for (const [label, options, exportOptions, expected] of [
  ['login HTML', { nativeBody: '<html><input name="logintoken"></html>' }, {}, /^Some calendar data could not be read\./],
  ['blank HTTP success', { nativeBody: '' }, {}, /^Some calendar data could not be read\./],
  ['plaintext HTTP success', { nativeBody: 'not a calendar' }, {}, /^Some calendar data could not be read\./],
  ['balanced empty calendar', { nativeBody: diagnosticEmptyCalendar }, {}, /^No exportable events were found\./],
  ['garbage inside balanced wrapper', { nativeBody: 'BEGIN:VCALENDAR\r\nFICTIONAL_PRIVATE_DETAIL\r\nEND:VCALENDAR\r\n' }, {}, /^Some calendar data could not be read\./],
  ['garbage after calendar version', { nativeBody: diagnosticEmptyCalendar.replace('END:VCALENDAR', 'FICTIONAL_PRIVATE_DETAIL\r\nEND:VCALENDAR') }, {}, /^Some calendar data could not be read\./],
  ['empty version parameter', { nativeBody: diagnosticEmptyCalendar.replace('VERSION:', 'VERSION;:') }, {}, /^Some calendar data could not be read\./],
  ['valueless version parameter name', { nativeBody: diagnosticEmptyCalendar.replace('VERSION:', 'VERSION;FICTIONAL_PRIVATE_DETAIL:') }, {}, /^Some calendar data could not be read\./],
  ['raw unusable event with no calendar version', { nativeBody: 'BEGIN:VCALENDAR\r\nBEGIN:VEVENT\r\nUID:FICTIONAL_PRIVATE_DETAIL\r\nEND:VEVENT\r\nEND:VCALENDAR\r\n' }, {}, /^Some calendar data could not be read\./],
  ['bare empty wrapper', { nativeBody: 'BEGIN:VCALENDAR\r\nEND:VCALENDAR\r\n' }, {}, /^Some calendar data could not be read\./],
  ['folded calendar version', { nativeBody: diagnosticEmptyCalendar.replace('2.0', '2.\r\n 0') }, {}, /^No exportable events were found\./],
  ['parameterized calendar extension', { nativeBody: diagnosticEmptyCalendar.replace('END:VCALENDAR', 'X-FICTIONAL;LABEL="a:b":sample\r\nEND:VCALENDAR') }, {}, /^No exportable events were found\./],
  ['timeline fallback failure', { failedTimeline: true }, {}, /^Some calendar data could not be read\./],
  ['course catalog fallback failure', { failedCatalog: true }, {}, /^Some calendar data could not be read\./],
  ['one-course HTTP failure', { assignments: { 1: '503' } }, { courseId: 1 }, /^Some calendar data could not be read\./],
  ['enrolled-course read rejected', { courses: [{ id: 1 }], assignments: { 1: 'reject' } }, {}, /^Some calendar data could not be read\./],
  ['expired assignment session', { assignments: { 1: '<input name="logintoken">' } }, { courseId: 1 }, /^Some calendar data could not be read\./],
]) {
  test('explicit month uses real reader boundaries: ' + label, async (t) => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'vsuee-calendar-reader-'));
    t.after(() => fs.rm(dir, { recursive: true, force: true }));
    const dest = path.join(dir, 'existing.ics');
    const prior = Buffer.from('fictional saved calendar');
    await fs.writeFile(dest, prior);
    const nativeRequests = [];
    const client = calendarDiagnosticClient({ ...options, nativeRequests });
    await assert.rejects(client.exportCalendarIcs(dest, { period: 'monthnow', ...exportOptions }), (error) => {
      assert.match(error.message, expected);
      assert.match(error.message, /The export was not written\./);
      assert.doesNotMatch(error.message, /FICTIONAL_PRIVATE_DETAIL/);
      return true;
    });
    assert.deepEqual(await fs.readFile(dest), prior);
    assert.deepEqual(nativeRequests, options.nativeBody === undefined ? [] : ['monthnow']);
  });
}

for (const [label, options, expected] of [
  ['good sibling assignment', { courses: [{ id: 1, fullname: 'First' }, { id: 2, fullname: 'Second' }],
    assignments: { 1: 'reject', 2: diagnosticGoodAssignment } }, 'SUMMARY:[Second] Surviving task Due'],
  ['good native event despite malformed calendar property', {
    nativeBody: diagnosticGoodCalendar.replace('VERSION:2.0', 'VERSION:2.0\r\nFICTIONAL_PRIVATE_DETAIL'),
  }, 'SUMMARY:Native sample'],
  ['good native event despite fallback failure', { nativeBody: diagnosticGoodCalendar, failedTimeline: true }, 'SUMMARY:Native sample'],
]) {
  test('calendar preserves viable reader result: ' + label, async (t) => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'vsuee-calendar-reader-'));
    t.after(() => fs.rm(dir, { recursive: true, force: true }));
    const dest = path.join(dir, 'output.ics');
    const nativeRequests = [];
    const client = calendarDiagnosticClient({ ...options, nativeRequests });
    const period = options.nativeBody === undefined ? 'recentupcoming' : 'monthnow';
    const receipt = await client.exportCalendarIcs(dest, { period });
    const lines = (await fs.readFile(dest, 'utf8')).split(/\r?\n/);
    assert.equal(receipt.eventCount, 1);
    assert.equal(lines.filter((line) => line === 'BEGIN:VEVENT').length, 1);
    assert.deepEqual(lines.filter((line) => line.startsWith('SUMMARY:')), [expected]);
    assert.deepEqual(nativeRequests, options.nativeBody === undefined ? [] : [period]);
  });
}

const scopedEmptyAssignmentPage = '<body id="page-mod-assign-index" class="course-2">'
  + '<div class="alert-danger">There are no Assignments in this course</div></body>';
const scopedTimelineEvent = { id: 70, name: 'Fictional scoped event', timestart: 1797048000 };
const malformedTimelineCourse = { id: 'FICTIONAL_PRIVATE_DETAIL' };

for (const [label, course, expected] of [
  ['malformed supplied course', malformedTimelineCourse, /^Some calendar data could not be read\./],
  ['absent course', undefined, /^No exportable events were found\./],
  ['valid different course', { id: 3 }, /^No exportable events were found\./],
]) {
  test('course-scoped timeline distinguishes ' + label, async (t) => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'vsuee-calendar-scope-identity-'));
    t.after(() => fs.rm(dir, { recursive: true, force: true }));
    const dest = path.join(dir, 'prior.ics');
    const prior = Buffer.from('fictional prior calendar');
    await fs.writeFile(dest, prior);
    const client = calendarDiagnosticClient({
      assignments: { 2: scopedEmptyAssignmentPage },
      timelineRows: [{ ...scopedTimelineEvent, course }],
    });
    await assert.rejects(client.exportCalendarIcs(dest, { period: 'monthnow', courseId: 2 }), (error) => {
      assert.match(error.message, expected);
      assert.doesNotMatch(error.message, /FICTIONAL_PRIVATE_DETAIL/);
      return true;
    });
    assert.deepEqual(await fs.readFile(dest), prior);
  });
}

test('course-scoped timeline salvages a usable sibling beside malformed course data', async (t) => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'vsuee-calendar-scope-sibling-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const dest = path.join(dir, 'clean.ics');
  const client = calendarDiagnosticClient({
    assignments: { 2: scopedEmptyAssignmentPage },
    timelineRows: [
      { ...scopedTimelineEvent, course: malformedTimelineCourse, name: 'FICTIONAL_PRIVATE_DETAIL' },
      { ...scopedTimelineEvent, course: { id: 2, fullname: 'Selected course' } },
    ],
  });
  const result = await client.exportCalendarIcs(dest, { period: 'recentupcoming', courseId: 2 });
  assert.equal(result.eventCount, 1);
  const resultText = await fs.readFile(dest, 'utf8');
  assert.match(resultText, /SUMMARY:\[Selected course\] Fictional scoped event/);
  assert.doesNotMatch(resultText, /FICTIONAL_PRIVATE_DETAIL/);
});

test('calendar without a version salvages a usable native event and reports malformed source', async (t) => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'vsuee-calendar-unversioned-salvage-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const dest = path.join(dir, 'saved.ics');
  const body = diagnosticGoodCalendar.replace('VERSION:2.0\r\n', '');
  const client = calendarDiagnosticClient({ nativeBody: body });
  const receipt = await client.exportCalendarIcs(dest, { period: 'monthnow' });
  assert.equal(receipt.eventCount, 1);
  assert.equal(receipt.nativeCalendarMalformed, true);
  const lines = (await fs.readFile(dest, 'utf8')).split(/\r?\n/);
  assert.deepEqual(lines.filter(line => line.startsWith('SUMMARY:')), ['SUMMARY:Native sample']);
});

for (const period of ['monthnow', 'weeknext', 'custom']) {
  test('explicit-window export preserves old and fresh paths without verified bounds: ' + period, async (t) => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'vsuee-period-no-bounds-'));
    t.after(() => fs.rm(dir, { recursive: true, force: true }));
    const old = path.join(dir, 'previous.ics');
    const fresh = path.join(dir, 'never-created', 'calendar.ics');
    const original = Buffer.from('fictional saved calendar');
    await fs.writeFile(old, original);
    const nativeRequests = [];
    const client = calendarDiagnosticClient({
      nativeBody: diagnosticEmptyCalendar, nativeRequests,
      assignments: { 2: diagnosticGoodAssignment.replace('2026-12-12T04:00:00Z', '2099-01-02T12:00:00Z') },
    });
    for (const dest of [old, fresh]) {
      await assert.rejects(client.exportCalendarIcs(dest, { period, courseId: 2 }), /could not verify the requested period/);
    }
    assert.deepEqual(await fs.readFile(old), original);
    await assert.rejects(fs.stat(path.dirname(fresh)), { code: 'ENOENT' });
    assert.deepEqual(nativeRequests, [period, period]);
  });
}

test('explicit-window export keeps native events and reports omitted fallback', async (t) => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'vsuee-period-native-only-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const dest = path.join(dir, 'output.ics');
  const client = calendarDiagnosticClient({
    nativeBody: diagnosticGoodCalendar.replace('SUMMARY:Native sample', 'SUMMARY:Native sample\r\nCATEGORIES:Course 2'),
    assignments: { 2: diagnosticGoodAssignment.replace('2026-12-12T04:00:00Z', '2099-01-02T12:00:00Z') },
  });
  const receipt = await client.exportCalendarIcs(dest, { period: 'monthnow', courseId: 2 });
  const content = await fs.readFile(dest, 'utf8');
  assert.equal(receipt.eventCount, 1);
  assert.equal(receipt.omittedUnverifiedPeriodFallbackEvents, 1);
  assert.match(content, /SUMMARY:Native sample/);
  assert.doesNotMatch(content, /Surviving task/);
});

test('explicit-window export leaves default fallback unchanged', async (t) => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'vsuee-period-default-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const dest = path.join(dir, 'default.ics');
  for (const options of [{}, { period: 'recentupcoming' }]) {
    const client = calendarDiagnosticClient({ nativeBody: diagnosticEmptyCalendar,
      assignments: { 2: diagnosticGoodAssignment } });
    const receipt = await client.exportCalendarIcs(dest, { ...options, courseId: 2 });
    assert.equal(receipt.eventCount, 1);
    assert.equal(receipt.omittedUnverifiedPeriodFallbackEvents, undefined);
    assert.match(await fs.readFile(dest, 'utf8'), /Surviving task Due/);
  }
});

test('explicit-window CLI keeps omission warning separate from JSON', async (t) => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'vsuee-period-cli-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const setup = `
    import { MoodleClient } from './lib/moodle-client.mjs';
    globalThis.fetch = () => { throw new Error('Unexpected external fetch'); };
    const original = MoodleClient.prototype.exportCalendarIcs;
    MoodleClient.prototype.exportCalendarIcs = (dest, opt) => original.call({
      sesskey: 'fictional', baseUrl: 'https://fixture.invalid',
      fetchWithAuth: async () => ({ ok: true, text: async () => dest.includes('no-native')
        ? ${JSON.stringify(diagnosticEmptyCalendar)} : ${JSON.stringify(diagnosticGoodCalendar)} }),
      getTimeline: async () => [{ id: 99, name: 'Outside fallback fixture', timestart: '2099-01-02T12:00:00Z' }],
      getAssignments: async () => [],
    }, dest, opt);
    const defaultRun = process.argv[1].includes('default-human');
    process.argv = [process.execPath, 'bin/vsuee.mjs', 'calendar',
      ...(defaultRun ? [] : ['--period', 'monthnow']), '--no-assignments', '--export', ...process.argv.slice(1)];
    await import('./bin/vsuee.mjs');
  `;
  const human = runVsueeCliFixture(dir, setup, [path.join(dir, 'human.ics')]);
  assert.equal(human.status, 0, human.stderr);
  assert.match(human.stderr, /Fallback events were omitted because the client could not verify the requested period/);
  assert.match(human.stdout, /^ Source:\s+Moodle iCal Export$/m);
  assert.doesNotMatch(human.stdout, /Synthesized Schedule/);
  const standard = runVsueeCliFixture(dir, setup, [path.join(dir, 'default-human.ics')]);
  assert.equal(standard.status, 0, standard.stderr);
  assert.match(standard.stdout, /^ Source:\s+Moodle iCal Export \+ Synthesized Schedule$/m);
  const file = path.join(dir, 'machine.ics');
  const json = runVsueeCliFixture(dir, setup, [file, '--json']);
  assert.equal(json.status, 0, json.stderr);
  assert.equal(json.stderr, '');
  const receipt = JSON.parse(json.stdout);
  assert.equal(receipt.eventCount, 1);
  assert.equal(receipt.omittedUnverifiedPeriodFallbackEvents, 1);
  const content = await fs.readFile(file, 'utf8');
  assert.match(content, /SUMMARY:Native sample/);
  assert.doesNotMatch(content, /Outside fallback fixture/);
  const prior = path.join(dir, 'no-native.ics');
  const saved = Buffer.from('fictional saved calendar');
  await fs.writeFile(prior, saved);
  const failed = runVsueeCliFixture(dir, setup, [prior, '--json']);
  assert.equal(failed.status, 1);
  assert.equal(failed.stdout, '');
  const error = JSON.parse(failed.stderr);
  assert.equal(error.error, true);
  assert.match(error.message, /The export was not written/);
  assert.match(error.message, /Check the period in Moodle/);
  assert.deepEqual(await fs.readFile(prior), saved);
});

const assignmentNoTopic = diagnosticGoodAssignment.replace('<td>Topic</td>', '');
for (const [label, input, expected] of [
  ['dashboard fallback', { dashboardBody: '<html><a href="/course/view.php?id=2">Dashboard Course</a></html>',
    assignments: { 2: diagnosticGoodAssignment } }, 'SUMMARY:[Dashboard Course] Surviving task Due'],
  ['missing catalog identity', { courses: [{ fullname: 'Missing identity' }, { id: 2, fullname: 'Second' }],
    assignments: { 2: diagnosticGoodAssignment } }, 'SUMMARY:[Second] Surviving task Due'],
  ['malformed catalog row', { courses: [null, { id: 2, fullname: 'Second' }],
    assignments: { 2: diagnosticGoodAssignment } }, 'SUMMARY:[Second] Surviving task Due'],
  ['malformed unused metadata', { courses: [{ id: 1, startdate: 'bad' }, { id: 2, fullname: 'Second' }],
    assignments: { 2: diagnosticGoodAssignment } }, 'SUMMARY:[Second] Surviving task Due'],
  ['dashboard fallback when all AJAX rows unusable', { courses: [null], dashboardBody: '<html><a href="/course/view.php?id=2">Biology</a></html>',
    assignments: { 2: diagnosticGoodAssignment } }, 'SUMMARY:[Biology] Surviving task Due'],
  ['assignment without topic column', { courses: [{ id: 1, fullname: 'First' }, { id: 2, fullname: 'Second' }],
    assignments: { 1: 'reject', 2: assignmentNoTopic } }, 'SUMMARY:[Second] Surviving task Due'],
  ['malformed timeline row', { timelineRows: [null, { id: 44, name: 'Good timeline event', timestart: 1797048000 }] }, 'SUMMARY:Good timeline event'],
]) {
  test('default period preserves a good calendar source: ' + label, async (t) => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'vsuee-calendar-good-source-'));
    t.after(() => fs.rm(dir, { recursive: true, force: true }));
    const dest = path.join(dir, 'out.ics');
    const client = calendarDiagnosticClient(input);
    const ajax = client.callAjax;
    let catalogCalls = 0;
    client.callAjax = async (method, ...args) => {
      if (method === 'core_course_get_enrolled_courses_by_timeline_classification' && ++catalogCalls > 1) {
        throw new Error('Repeated catalog fixture read');
      }
      return ajax(method, ...args);
    };
    const result = await client.exportCalendarIcs(dest, { period: 'recentupcoming' });
    assert.equal(result.eventCount, 1);
    const lines = (await fs.readFile(dest, 'utf8')).split(/\r?\n/);
    assert.deepEqual(lines.filter((line) => line.startsWith('SUMMARY:')), [expected]);
    assert.equal(catalogCalls, 1);
  });
}

for (const [label, body, expected] of [
  ['blank assignment page', '', /^Some calendar data could not be read\./],
  ['plaintext assignment page', 'gateway unavailable', /^Some calendar data could not be read\./],
  ['single-quoted assignment login', "<input name='logintoken'>", /^Some calendar data could not be read\./],
  ['assignment fatal error', '<div data-rel="fatalerror">FICTIONAL_PRIVATE_DETAIL</div>', /^Some calendar data could not be read\./],
  ['assignment invalid-session marker', '<div data-errorcode="invalidsesskey">FICTIONAL_PRIVATE_DETAIL</div>', /^Some calendar data could not be read\./],
  ['unrecognized empty table', '<html><table></table></html>', /^Some calendar data could not be read\./],
  ['Moodle access interstitial', '<html><h1>Service unavailable</h1></html>', /^Some calendar data could not be read\./],
  ['valid empty assignment page', '<body id="page-mod-assign-index" class="course-2"><div class="alert-danger">There are no Assignments in this course</div></body>', /^No exportable events were found\./],
  ['impossible ISO day would roll over', diagnosticGoodAssignment.replace('2026-12-12T04:00:00Z', '2026-02-30T04:00:00Z'), /Assignments with unreadable due dates were skipped/],
  ['impossible lowercase ISO day', diagnosticGoodAssignment.replace('2026-12-12T04:00:00Z', '2026-02-30t04:00:00z'), /Assignments with unreadable due dates were skipped/],
  ['impossible Moodle textual day', diagnosticGoodAssignment.replace('2026-12-12T04:00:00Z', 'Sunday, 29 February 2026, 11:59 PM'), /Assignments with unreadable due dates were skipped/],
  ['unrecognized numeric due date', diagnosticGoodAssignment.replace('2026-12-12T04:00:00Z', '0'), /Assignments with unreadable due dates were skipped/],
  ['unquoted Moodle fatal error', '<div data-rel=fatalerror>FICTIONAL_PRIVATE_DETAIL</div>', /^Some calendar data could not be read\./],
  ['unquoted Moodle session error', '<div data-errorcode=invalidsesskey>FICTIONAL_PRIVATE_DETAIL</div>', /^Some calendar data could not be read\./],
  ['assignment end beyond four-digit year', diagnosticGoodAssignment.replace('2026-12-12T04:00:00Z', '9999-12-31T23:55:00Z'), /Assignments with unreadable due dates were skipped/],
]) {
  test('explicit month reports invalid calendar input safely: ' + label, async (t) => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'vsuee-calendar-invalid-source-'));
    t.after(() => fs.rm(dir, { recursive: true, force: true }));
    const dest = path.join(dir, 'never-created', 'out.ics');
    const client = calendarDiagnosticClient({ assignments: { 2: body } });
    await assert.rejects(client.exportCalendarIcs(dest, { period: 'monthnow', courseId: 2 }), (error) => {
      assert.match(error.message, expected);
      return true;
    });
    await assert.rejects(fs.stat(path.dirname(dest)), { code: 'ENOENT' });
  });
}

for (const [label, input] of [
  ['timeline AJAX throws', { ajaxTimelineMode: 'throw' }],
  ['timeline AJAX shape unreadable', { ajaxTimelineMode: 'malformed' }],
  ['course AJAX throws', { ajaxCourseMode: 'throw' }],
  ['course AJAX shape unreadable', { ajaxCourseMode: 'malformed' }],
]) {
  test('empty HTML fallback cannot erase an observed source failure: ' + label, async (t) => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'vsuee-calendar-ajax-fault-'));
    t.after(() => fs.rm(dir, { recursive: true, force: true }));
    const dest = path.join(dir, 'existing.ics');
    const original = Buffer.from('fictional saved calendar');
    await fs.writeFile(dest, original);
    const client = calendarDiagnosticClient(input);
    await assert.rejects(client.exportCalendarIcs(dest, { period: 'monthnow' }), (error) => {
      assert.match(error.message, /^Some calendar data could not be read\./);
      assert.doesNotMatch(error.message, /FICTIONAL_PRIVATE_DETAIL/);
      return true;
    });
    assert.deepEqual(await fs.readFile(dest), original);
  });
}

for (const [label, input] of [
  ['redirect to another course', {
    assignments: { 2: diagnosticGoodAssignment },
    assignmentRedirects: { 2: 'https://fixture.invalid/mod/assign/index.php?id=3' },
  }],
  ['conflicting course body', {
    assignments: { 2: '<body id="page-mod-assign-index" class="course-3">' + diagnosticGoodAssignment + '</body>' },
  }],
]) {
  test('explicit calendar refuses mismatched assignment listing: ' + label, async (t) => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'vsuee-calendar-course-boundary-'));
    t.after(() => fs.rm(dir, { recursive: true, force: true }));
    const file = path.join(dir, 'prior.ics');
    const previous = Buffer.from('fictional private prior export');
    await fs.writeFile(file, previous);
    const client = calendarDiagnosticClient(input);
    await assert.rejects(client.exportCalendarIcs(file, { period: 'monthnow', courseId: 2 }),
      /^Error: Some calendar data could not be read\./);
    assert.deepEqual(await fs.readFile(file), previous);
  });
}

for (const [label, cell, expected] of [
  ['truncated', '', /^Some calendar data could not be read\./],
  ['blank', '<td></td>', /^Some calendar data could not be read\./],
  ['explicit no due date', '<td>No due date</td>', /^No exportable events were found\./],
]) {
  test('calendar assignment due cell distinguishes ' + label, async (t) => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'vsuee-calendar-due-cell-'));
    t.after(() => fs.rm(dir, { recursive: true, force: true }));
    const dest = path.join(dir, 'never-created', 'calendar.ics');
    const body = '<body id="page-mod-assign-index" class="course-2"><table><tr><td><a href="/mod/assign/view.php?id=21">Fictional task</a></td>'
      + cell + '</tr></table></body>';
    const client = calendarDiagnosticClient({ assignments: { 2: body } });
    await assert.rejects(client.exportCalendarIcs(dest, { period: 'monthnow', courseId: 2 }), (error) => {
      assert.match(error.message, expected);
      return true;
    });
    await assert.rejects(fs.stat(path.dirname(dest)), { code: 'ENOENT' });
  });
}

test('calendar keeps the valid same-ID sibling after a truncated due row', async (t) => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'vsuee-calendar-due-sibling-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const dest = path.join(dir, 'out.ics');
  const privateMarker = 'FICTIONAL_PRIVATE_TRUNCATED_DUE';
  const truncated = '<tr><td>Topic</td><td><a href="/mod/assign/view.php?id=21">'
    + privateMarker + '</a></td></tr>';
  const body = diagnosticGoodAssignment.replace('<table>', '<table>' + truncated);
  const client = calendarDiagnosticClient({ assignments: { 2: body } });
  const result = await client.exportCalendarIcs(dest, { period: 'recentupcoming', courseId: 2 });
  const ics = await fs.readFile(dest, 'utf8');
  const lines = ics.split(/\r?\n/);
  assert.equal(result.eventCount, 1);
  assert.equal(lines.filter((line) => line === 'BEGIN:VEVENT').length, 1);
  assert.deepEqual(lines.filter((line) => line.startsWith('DTSTART:')), ['DTSTART:20261212T040000Z']);
  const summaries = lines.filter((line) => line.startsWith('SUMMARY:'));
  assert.equal(summaries.length, 1);
  assert.match(summaries[0], /Surviving task Due$/);
  assert.ok(!ics.includes(privateMarker));
  assert.ok(!JSON.stringify(result).includes(privateMarker));
});

test('valid structured empties remain authoritative when optional HTML has no rows', async (t) => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'vsuee-calendar-empty-source-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const dest = path.join(dir, 'never-created', 'calendar.ics');
  const generic = '<html><h1>Service unavailable</h1></html>';
  const client = calendarDiagnosticClient({ nativeBody: diagnosticEmptyCalendar, dashboardBody: generic, timelineBody: generic });
  await assert.rejects(client.exportCalendarIcs(dest, { period: 'monthnow' }), /No exportable events were found/);
  await assert.rejects(fs.stat(path.dirname(dest)), { code: 'ENOENT' });
});
