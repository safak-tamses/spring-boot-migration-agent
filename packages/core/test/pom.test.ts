import { test } from 'node:test';
import assert from 'node:assert/strict';
import { PomFile } from '../src/pom/pom-file.js';
import { bootRefOf } from '../src/pom/boot.js';
import { detectCurrentBoot } from '../src/targets/index.js';
import { applySwaps } from '../src/steps/f4.js';

const POM = `<?xml version="1.0"?>
<project>
    <modelVersion>4.0.0</modelVersion>
    <parent>
        <groupId>org.springframework.boot</groupId>
        <artifactId>spring-boot-starter-parent</artifactId>
        <version>3.3.2</version>
    </parent>
    <artifactId>demo</artifactId>
    <properties>
        <java.version>17</java.version>
        <lib.version>1.0</lib.version>
    </properties>
    <dependencies>
        <!-- web -->
        <dependency>
            <groupId>org.springframework.boot</groupId>
            <artifactId>spring-boot-starter-web</artifactId>
        </dependency>
        <dependency>
            <groupId>com.x</groupId>
            <artifactId>lib</artifactId>
            <version>\${lib.version}</version>
        </dependency>
    </dependencies>
</project>
`;

test('edits preserve formatting and comments', () => {
  const p = new PomFile('pom.xml', POM).setParentVersion('3.3.13');
  assert.equal(p.text, POM.replace('<version>3.3.2</version>', '<version>3.3.13</version>'));
});

test('property-backed versions are updated through the property', () => {
  const p = new PomFile('pom.xml', POM);
  const d = p.findDependency('com.x', 'lib')!;
  assert.equal(d.version, '1.0');
  const next = p.setDependencyVersion(d, '2.0');
  assert.equal(next.properties()['lib.version'], '2.0');
  assert.ok(next.text.includes('<version>${lib.version}</version>'));
});

test('add/remove dependency keeps indentation', () => {
  const p = new PomFile('pom.xml', POM).addDependency({ groupId: 'org.springframework.boot', artifactId: 'spring-boot-properties-migrator', scope: 'runtime' });
  assert.match(p.text, /\n {8}<dependency>\n {12}<groupId>org.springframework.boot<\/groupId>\n {12}<artifactId>spring-boot-properties-migrator<\/artifactId>\n {12}<scope>runtime<\/scope>\n {8}<\/dependency>\n {4}<\/dependencies>/);
  const back = p.removeDependency({ groupId: 'org.springframework.boot', artifactId: 'spring-boot-properties-migrator' });
  assert.equal(back.text, POM);
});

test('boot reference kinds and enterprise parents are never guessed', () => {
  assert.equal(bootRefOf(new PomFile('pom.xml', POM)).kind, 'parent');
  const ent = POM.replace('<groupId>org.springframework.boot</groupId>\n        <artifactId>spring-boot-starter-parent</artifactId>', '<groupId>com.corp</groupId>\n        <artifactId>corp-parent</artifactId>');
  const r = bootRefOf(new PomFile('pom.xml', ent), ['com.corp:corp-parent']);
  assert.equal(r.kind, 'enterprise-parent');
  assert.equal(r.version, undefined);
  assert.equal(detectCurrentBoot([new PomFile('pom.xml', ent)], ['com.corp:corp-parent']).source, 'unresolved');
  const mixed = detectCurrentBoot([new PomFile('a/pom.xml', POM), new PomFile('b/pom.xml', POM.replace('3.3.2', '3.2.0'))]);
  assert.equal(mixed.source, 'mixed');
});

test('coordinate swaps rename, add-when-present and remove', () => {
  const p = new PomFile('pom.xml', POM);
  const r = applySwaps(p, [{ from: 'com.x:lib', to: 'com.y:lib2', version: '3.0' }]);
  assert.ok(r.pom.findDependency('com.y', 'lib2'));
  assert.equal(r.pom.findDependency('com.y', 'lib2')!.version, '3.0');
  const rm = applySwaps(p, [{ from: 'com.x:lib', remove: true }]);
  assert.equal(rm.pom.findDependency('com.x', 'lib'), undefined);
});

test('compile errors: Windows /D:/ paths are project-relative, symbols split clusters', async () => {
  const { parseCompileErrors, relPath } = await import('../src/steps/maven.js');
  const { clusterErrors } = await import('../src/steps/compile-errors.js');
  const root = 'D:\\dev\\projects\\portfolio-summary-bff';
  assert.equal(relPath(root, '/D:/dev/projects/portfolio-summary-bff/src/test/java/A.java'), 'src/test/java/A.java');
  assert.equal(relPath(root, 'd:\\dev\\projects\\portfolio-summary-bff\\src\\B.java'), 'src/B.java');
  assert.equal(relPath('/repo', '/repo/src/C.java'), 'src/C.java');
  const log = [
    '[ERROR] /D:/dev/projects/portfolio-summary-bff/src/test/java/a/XControllerTest.java:[58,6] cannot find symbol',
    '  symbol:   class WebMvcTest',
    '  location: package org.springframework.boot.test.autoconfigure.web.servlet',
    '[ERROR] /D:/dev/projects/portfolio-summary-bff/src/test/java/a/YControllerTest.java:[12,2] cannot find symbol',
    '  symbol:   class WebMvcTest',
    '[ERROR] /D:/dev/projects/portfolio-summary-bff/src/test/java/a/ZServiceTest.java:[30,9] cannot find symbol',
    '  symbol:   class ObjectMapper',
  ].join('\r\n');
  const errs = parseCompileErrors(log, root);
  assert.equal(errs[0]!.file, 'src/test/java/a/XControllerTest.java');
  assert.equal(errs[0]!.symbol, 'class WebMvcTest');
  assert.equal(errs[0]!.location, 'package org.springframework.boot.test.autoconfigure.web.servlet');
  const cl = clusterErrors(errs);
  assert.equal(cl.length, 2);
  assert.equal(cl[0]!.errors.length, 2);
  assert.match(cl[0]!.code, /WebMvcTest/);
});
