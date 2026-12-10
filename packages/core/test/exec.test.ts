import { test } from 'node:test';
import assert from 'node:assert/strict';
import { commandName, mergeEnv, winQuote } from '../src/exec.js';

test('winQuote: cmd.exe quoting for .cmd/.bat launches (Windows spawn EINVAL workaround)', () => {
  assert.equal(winQuote('-B'), '-B');
  assert.equal(winQuote('help:effective-pom'), 'help:effective-pom');
  assert.equal(winQuote('-Doutput=C:\\Users\\U1\\AppData\\Local\\Temp\\sbu-x\\effective-pom.xml'), '"-Doutput=C:\\Users\\U1\\AppData\\Local\\Temp\\sbu-x\\effective-pom.xml"');
  assert.equal(winQuote('C:\\Program Files\\Maven\\bin\\mvn.cmd'), '"C:\\Program Files\\Maven\\bin\\mvn.cmd"');
  assert.equal(winQuote('C:\\dir with space\\'), '"C:\\dir with space\\\\"');
  assert.equal(winQuote(''), '""');
});

test('allow-list names ignore directories, Windows extensions and case', () => {
  assert.equal(commandName('C:\\INTELLIJ_TOOLS\\java17\\bin\\java.exe'), 'java');
  assert.equal(commandName('D:/tools/apache-maven-3.8.8/bin/mvn.cmd'), 'mvn');
  assert.equal(commandName('d:\\proj\\mvnw.cmd'), 'mvnw');
  assert.equal(commandName('/usr/bin/git'), 'git');
  assert.equal(commandName('Git.EXE'), 'git');
});

test('Windows env merge replaces Path case-insensitively', () => {
  const env = mergeEnv({ Path: 'C:\\old', JAVA_HOME: 'x' }, { PATH: 'C:\\jdk\\bin;C:\\old' }, true);
  assert.deepEqual(Object.keys(env).filter((k) => k.toLowerCase() === 'path'), ['PATH']);
  assert.equal(env.PATH, 'C:\\jdk\\bin;C:\\old');
  const posix = mergeEnv({ PATH: '/bin' }, { PATH: '/jdk/bin:/bin' }, false);
  assert.equal(posix.PATH, '/jdk/bin:/bin');
});
