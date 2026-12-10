import { test } from 'node:test';
import assert from 'node:assert/strict';
import { winQuote } from '../src/exec.js';

test('winQuote: cmd.exe quoting for .cmd/.bat launches (Windows spawn EINVAL workaround)', () => {
  assert.equal(winQuote('-B'), '-B');
  assert.equal(winQuote('help:effective-pom'), 'help:effective-pom');
  assert.equal(winQuote('-Doutput=C:\\Users\\U1\\AppData\\Local\\Temp\\sbu-x\\effective-pom.xml'), '"-Doutput=C:\\Users\\U1\\AppData\\Local\\Temp\\sbu-x\\effective-pom.xml"');
  assert.equal(winQuote('C:\\Program Files\\Maven\\bin\\mvn.cmd'), '"C:\\Program Files\\Maven\\bin\\mvn.cmd"');
  assert.equal(winQuote('C:\\dir with space\\'), '"C:\\dir with space\\\\"');
  assert.equal(winQuote(''), '""');
});
