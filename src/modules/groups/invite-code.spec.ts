import { isStrongInviteCode } from './groups.service';

describe('isStrongInviteCode', () => {
  it('accepts the 10-character format', () => {
    expect(isStrongInviteCode('TKAB23CD45')).toBe(true);
  });

  it('rejects old short codes and look-alike characters', () => {
    expect(isStrongInviteCode('TK94A2')).toBe(false);
    expect(isStrongInviteCode('TKAB23CD4O')).toBe(false); // letter O
    expect(isStrongInviteCode('TKAB23CD41')).toBe(false); // digit 1
    expect(isStrongInviteCode('tkab23cd45')).toBe(false);
    expect(isStrongInviteCode('')).toBe(false);
    expect(isStrongInviteCode(undefined)).toBe(false);
  });
});
