import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import YAML from 'yaml';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, '..');
const CLI_PATH = path.join(REPO_ROOT, 'eleventy-new-post.js');

const PTY_DRIVER = `
import json, os, pty, select, sys, time

cwd = sys.argv[1]
cli_path = sys.argv[2]
args = json.loads(sys.argv[3])
steps = json.loads(sys.argv[4])

pid, fd = pty.fork()
if pid == 0:
    os.chdir(cwd)
    os.execvp('node', ['node', cli_path, *args])

output = b''
cursor = 0
deadline = time.monotonic() + 10.0

try:
    for marker, keys in steps:
        marker_bytes = marker.encode('utf-8')
        while marker_bytes not in output[cursor:]:
            remaining = deadline - time.monotonic()
            if remaining <= 0:
                raise TimeoutError(f"Timed out waiting for {marker!r}; got:\\n{output.decode('utf-8', 'replace')}")
            r, _, _ = select.select([fd], [], [], min(0.2, remaining))
            if r:
                try:
                    chunk = os.read(fd, 4096)
                    if not chunk:
                        break
                    output += chunk
                except OSError:
                    break
        idx = output.find(marker_bytes, cursor)
        if idx == -1:
            raise RuntimeError(f"Process exited before {marker!r}; got:\\n{output.decode('utf-8', 'replace')}")
        cursor = idx + len(marker_bytes)
        os.write(fd, keys.encode('utf-8'))

    while True:
        remaining = deadline - time.monotonic()
        if remaining <= 0:
            break
        r, _, _ = select.select([fd], [], [], min(0.2, remaining))
        if not r:
            continue
        try:
            chunk = os.read(fd, 4096)
            if not chunk:
                break
            output += chunk
        except OSError:
            break
finally:
    os.close(fd)

_, status = os.waitpid(pid, 0)
exit_code = os.waitstatus_to_exitcode(status)
sys.stdout.write(output.decode('utf-8', 'replace'))
sys.exit(exit_code)
`;

function runCliPty(cwd, args, steps) {
  return execFileSync(
    'python3',
    ['-c', PTY_DRIVER, cwd, CLI_PATH, JSON.stringify(args), JSON.stringify(steps)],
    { encoding: 'utf8' }
  );
}

function createEleventyFixture(configOverrides = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), '11ty-np-test-'));
  fs.writeFileSync(path.join(dir, 'eleventy.config.js'), 'module.exports = {};\n');
  fs.mkdirSync(path.join(dir, 'src', 'posts'), { recursive: true });
  fs.writeFileSync(
    path.join(dir, '11ty-np.md'),
    '---\nlayout: default\ntitle: \ndate:\ncategories: \ntags: \n---\n'
  );
  const config = {
    editorCmd: 'code',
    openAfterCreate: false,
    paragraphCount: 4,
    postsFolder: 'src/posts',
    promptCategory: false,
    promptTag: true,
    promptTargetFolder: false,
    promptTemplateFile: false,
    templateFile: '11ty-np.md',
    timeStamp: false,
    useYear: false,
    hiddenExtension: false,
    ...configOverrides
  };
  fs.writeFileSync(path.join(dir, '11ty-np.json'), JSON.stringify(config, null, 2));
  return dir;
}

function parseFrontmatter(filePath) {
  const content = fs.readFileSync(filePath, 'utf8');
  const docs = YAML.parseAllDocuments(content, { logLevel: 'silent' });
  return docs[0].toJSON();
}

describe('eleventy-new-post tag support (#4)', () => {
  it('adds promptTag: false when updating an existing config with -u', () => {
    const dir = createEleventyFixture();
    try {
      const legacyConfig = JSON.parse(fs.readFileSync(path.join(dir, '11ty-np.json'), 'utf8'));
      delete legacyConfig.promptTag;
      fs.writeFileSync(path.join(dir, '11ty-np.json'), JSON.stringify(legacyConfig, null, 2));

      execFileSync('node', [CLI_PATH, '-u'], { cwd: dir, encoding: 'utf8' });

      const updated = JSON.parse(fs.readFileSync(path.join(dir, '11ty-np.json'), 'utf8'));
      assert.equal(updated.promptTag, false);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('skips tag prompt when promptTag is false', () => {
    const dir = createEleventyFixture({ promptTag: false });
    try {
      fs.writeFileSync(
        path.join(dir, 'src', 'posts', 'existing.md'),
        '---\ntitle: Existing\ntags:\n  - web\n---\n'
      );

      const out = runCliPty(dir, [], [['Enter a title for the post:', 'No Tag Prompt\r']]);
      assert.doesNotMatch(out, /Select one or more tags/);

      const fm = parseFrontmatter(path.join(dir, 'src', 'posts', 'no-tag-prompt.md'));
      assert.equal(fm.title, 'No Tag Prompt');
      assert.equal(fm.tags, null);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('scans existing post tags (ignoring .json files) and writes selected single tag', () => {
    const dir = createEleventyFixture({ promptTag: true, promptCategory: false });
    try {
      fs.writeFileSync(
        path.join(dir, 'src', 'posts', 'posts.json'),
        JSON.stringify({ tags: ['directory-only'] })
      );
      fs.writeFileSync(
        path.join(dir, 'src', 'posts', 'post-1.md'),
        '---\ntitle: First\ntags:\n  - web\n  - tech\n---\n'
      );
      fs.writeFileSync(
        path.join(dir, 'src', 'posts', 'post-2.md'),
        '---\ntitle: Second\ntags: life\n---\n'
      );

      // Sorted choices: Untagged (0), life (1), tech (2), web (3)
      // Move down twice to 'tech', toggle with space, submit with enter.
      const out = runCliPty(dir, [], [
        ['Enter a title for the post:', 'Tagged Single\r'],
        ['Select one or more tags from the list below:', '\x1b[B\x1b[B \r']
      ]);
      assert.match(out, /life/);
      assert.match(out, /tech/);
      assert.match(out, /web/);
      assert.doesNotMatch(out, /directory-only/);

      const fm = parseFrontmatter(path.join(dir, 'src', 'posts', 'tagged-single.md'));
      assert.deepEqual(fm.tags, ['tech']);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('supports selecting multiple tags or clearing selection when Untagged is chosen', () => {
    const dir = createEleventyFixture({ promptTag: true, promptCategory: false });
    try {
      fs.writeFileSync(
        path.join(dir, 'src', 'posts', 'post-1.md'),
        '---\ntitle: First\ntags:\n  - alpha\n  - beta\n---\n'
      );

      // Sorted choices: Untagged (0), alpha (1), beta (2). Select alpha and beta.
      runCliPty(dir, [], [
        ['Enter a title for the post:', 'Multi Tag\r'],
        ['Select one or more tags from the list below:', '\x1b[B \x1b[B \r']
      ]);
      const multiFm = parseFrontmatter(path.join(dir, 'src', 'posts', 'multi-tag.md'));
      assert.deepEqual(multiFm.tags, ['alpha', 'beta']);

      // Select Untagged (0) AND alpha (1) -> should ignore other tags and write []
      const untaggedOut = runCliPty(dir, [], [
        ['Enter a title for the post:', 'Untagged Post\r'],
        ['Select one or more tags from the list below:', ' \x1b[B \r']
      ]);
      assert.match(untaggedOut, /Untagged selected, ignoring other selected tags/);
      const untaggedFm = parseFrontmatter(path.join(dir, 'src', 'posts', 'untagged-post.md'));
      assert.deepEqual(untaggedFm.tags, []);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('supports prompting for both categories and tags in the same run', () => {
    const dir = createEleventyFixture({ promptCategory: true, promptTag: true });
    try {
      fs.writeFileSync(
        path.join(dir, 'src', 'posts', 'post-1.md'),
        '---\ntitle: Existing\ncategories:\n  - News\ntags:\n  - release\n---\n'
      );

      // Categories sorted: News (0), Uncategorized (1) -> select News
      // Tags sorted: Untagged (0), release (1) -> down to release, select
      runCliPty(dir, [], [
        ['Enter a title for the post:', 'Both Fields\r'],
        ['Select one or more categories from the list below:', ' \r'],
        ['Select one or more tags from the list below:', '\x1b[B \r']
      ]);

      const fm = parseFrontmatter(path.join(dir, 'src', 'posts', 'both-fields.md'));
      assert.deepEqual(fm.categories, ['News']);
      assert.deepEqual(fm.tags, ['release']);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('handles empty posts folder gracefully when promptTag is true', () => {
    const dir = createEleventyFixture({ promptCategory: false, promptTag: true });
    try {
      const out = runCliPty(dir, [], [['Enter a title for the post:', 'Empty Folder\r']]);
      assert.doesNotMatch(out, /Select one or more tags/);

      const fm = parseFrontmatter(path.join(dir, 'src', 'posts', 'empty-folder.md'));
      assert.deepEqual(fm.tags, []);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
