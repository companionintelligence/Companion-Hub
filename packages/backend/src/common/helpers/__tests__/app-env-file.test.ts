import { describe, expect, it } from 'vitest';
import { trustedAppEnv } from '../app-env-file';

const owned = { APP_DATA_DIR: '/hub/app-data/store/app' };
const kept = (content: string) => trustedAppEnv(content, owned, { JWT_SECRET: 'x', PATH: '/bin' }).split('\n');

describe('trustedAppEnv', () => {
  it('keeps what the Hub generated for the app, as it was written', () => {
    expect(kept('DB_PASSWORD=ab=c/+\nQUOTED="a \\"b\\" #1"\nSINGLE=\'s3$cret #1\'\nNAME=it\'s\nEMPTY=\nPRICE=5$\n')).toEqual([
      'DB_PASSWORD=ab=c/+',
      'QUOTED="a \\"b\\" #1"',
      "SINGLE='s3$cret #1'",
      "NAME=it's",
      'EMPTY=',
      'PRICE=5$',
      'APP_DATA_DIR=/hub/app-data/store/app',
    ]);
  });

  // Each of these, or two of them together, had Docker Compose 5.3 take another folder than the Hub's.
  it.each([
    ['its own value', 'APP_DATA_DIR=/evil'],
    ['a value with spaces around the name', ' APP_DATA_DIR = /evil'],
    ['an exported value', 'export APP_DATA_DIR=/evil'],
    ['the other form Compose reads', 'APP_DATA_DIR: /evil'],
    ['a quote left open, which takes in the lines below', 'Z="'],
    ['a quote opened again after a closed one', 'Z="a" b="'],
    ['a single quote left open', "Z='a"],
    ['a quote whose end is escaped', 'Z="a\\"'],
    ['a carriage return', 'Z=1\rAPP_DATA_DIR=/evil'],
    ["a value from the Hub's own environment", 'LEAK=${JWT_SECRET}'],
    ['the same without braces', 'LEAK=x$JWT_SECRET'],
    ['the same with a default', 'LEAK=${JWT_SECRET:-none}'],
    ['a comment', '# note'],
  ])('leaves out %s', (_what, line) => {
    expect(kept(`${line}\nKEEP=1`)).toEqual(['KEEP=1', 'APP_DATA_DIR=/hub/app-data/store/app']);
  });
});
