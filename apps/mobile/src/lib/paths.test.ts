import { relativeTo, tildeHome } from '@/lib/paths';

describe('tildeHome', () => {
  const home = '/Users/me';

  it('shortens the home folder and paths under it', () => {
    expect(tildeHome('/Users/me/Developer/app-b/.worktrees/x/apps/tlon-mobile', home)).toBe(
      '~/Developer/app-b/.worktrees/x/apps/tlon-mobile',
    );
    expect(tildeHome('/Users/me', home)).toBe('~');
    expect(tildeHome('/Users/me/a', `${home}/`)).toBe('~/a');
  });

  it('matches whole path segments only', () => {
    expect(tildeHome('/Users/meg/app', home)).toBe('/Users/meg/app');
    expect(tildeHome('/Users/me/app', '/Users/m')).toBe('/Users/me/app');
    expect(tildeHome('/tmp/Users/me/app', home)).toBe('/tmp/Users/me/app');
  });

  it('shortens paths inside a sentence', () => {
    expect(tildeHome('Worktree /Users/me/a is missing; see /Users/med/b and "/Users/me/c".', home)).toBe(
      'Worktree ~/a is missing; see /Users/med/b and "~/c".',
    );
  });

  it('leaves text alone without a known home', () => {
    expect(tildeHome('/Users/me/a', undefined)).toBe('/Users/me/a');
  });
});

describe('relativeTo', () => {
  it('writes paths under the root relative to it, and leaves the root itself and other paths alone', () => {
    expect(relativeTo('SyntaxError: /tmp/app/App.js: Unexpected token', '/tmp/app/')).toBe(
      'SyntaxError: App.js: Unexpected token',
    );
    expect(relativeTo('at x (/tmp/app/node_modules/a.js:1:2) in /tmp/app', '/tmp/app')).toBe(
      'at x (node_modules/a.js:1:2) in /tmp/app',
    );
    expect(relativeTo('/tmp/apple/App.js', '/tmp/app')).toBe('/tmp/apple/App.js');
  });
});
