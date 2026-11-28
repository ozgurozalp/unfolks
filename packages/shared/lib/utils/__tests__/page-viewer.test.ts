import { describe, expect, it } from 'vitest';

import { accountChanged, createSessionCache, extractPageViewer, sessionViewer } from '../session-cache';
import { resolveViewer } from '../user-list';

const profile = {
  id: '42',
  fbid: '17',
  username: 'me',
  full_name: 'Me {"}" Ö',
  profile_pic_url: 'https://cdn/p.jpg?a=1&b=2',
  profile_pic_url_hd: 'https://cdn/p_hd.jpg',
};

const page = (data: object, id = '42') =>
  `<script>{"define":[["Other",[],{"a":1},1],["PolarisViewer",[],${JSON.stringify({ data, id })},7],["Next",[],{},2]]}</script>`;

describe('extractPageViewer', () => {
  it('reads the profile card fields from the page data', () => {
    expect(extractPageViewer(page({ ...profile, biography: 'bio' }), '42')).toEqual(profile);
  });

  it('refuses the data of a page loaded with another account', () => {
    expect(extractPageViewer(page(profile), '7')).toBeNull();
  });

  it('skips an empty entry and reads the next one', () => {
    const loggedOut = '["PolarisViewer",[],{"data":null,"id":null},7]';
    expect(extractPageViewer(loggedOut, '42')).toBeNull();
    expect(extractPageViewer(loggedOut + page(profile), '42')).toEqual(profile);
  });

  it('returns null for missing, cut off or incomplete data', () => {
    expect(extractPageViewer('', '42')).toBeNull();
    expect(extractPageViewer(page(profile).slice(0, 120), '42')).toBeNull();
    expect(extractPageViewer(page({ id: '42' }), '42')).toBeNull();
  });
});

describe('sessionViewer', () => {
  it('is the profile when there is one', () => {
    expect(sessionViewer({ config: { viewerId: '42', csrf_token: '', viewer: profile } })).toEqual(profile);
  });

  it('still names the account when only cookies are known', () => {
    const viewer = sessionViewer({ config: { viewerId: '42', csrf_token: '' } });
    expect(viewer).toMatchObject({ id: '42', username: '' });
  });

  it('a nameless account is never saved as a profile', () => {
    const viewer = sessionViewer({ config: { viewerId: '42', csrf_token: '' } });
    expect(createSessionCache({ config: { viewerId: '42', csrf_token: '', viewer } }, 1)).toBeNull();
  });
});

describe('accountChanged', () => {
  it('compares the loaded account with the cookie', () => {
    expect(accountChanged('42', 'ds_user_id=42')).toBe(false);
    expect(accountChanged('42', 'ds_user_id=7')).toBe(true);
  });

  it('a missing cookie is a sign-out, not a switch', () => {
    expect(accountChanged('42', 'csrftoken=x')).toBe(false);
  });
});

describe('resolveViewer', () => {
  const nameless = { ...profile, username: '', full_name: '', profile_pic_url: '', profile_pic_url_hd: '', fbid: '' };

  it('reports a switch even when the new account has no profile data', () => {
    expect(resolveViewer(profile, { ...nameless, id: '7' })).toEqual({
      viewer: { ...nameless, id: '7' },
      changed: true,
    });
  });

  it('keeps the known profile when the same account arrives without one', () => {
    expect(resolveViewer(profile, nameless)).toEqual({ viewer: profile, changed: false });
  });

  it('takes a fresh profile of the same account', () => {
    const renamed = { ...profile, username: 'new' };
    expect(resolveViewer(profile, renamed)).toEqual({ viewer: renamed, changed: false });
    expect(resolveViewer(nameless, profile)).toEqual({ viewer: profile, changed: false });
  });

  it('a first account is not a switch', () => {
    expect(resolveViewer(null, profile)).toEqual({ viewer: profile, changed: false });
  });
});
