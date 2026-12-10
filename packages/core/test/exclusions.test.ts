import { test } from 'node:test';
import assert from 'node:assert/strict';
import { PomFile, applyExclusions, planExclusions } from '../src/index.js';

const POM = `<project>
    <dependencies>
        <dependency>
            <groupId>com.corp</groupId>
            <artifactId>micro-security-starter</artifactId>
        </dependency>
        <dependency>
            <groupId>org.springframework.boot</groupId>
            <artifactId>spring-boot-starter-test</artifactId>
            <exclusions>
                <exclusion>
                    <groupId>org.mockito</groupId>
                    <artifactId>mockito-core</artifactId>
                </exclusion>
            </exclusions>
            <scope>test</scope>
        </dependency>
    </dependencies>
</project>
`;
const TREE = { groupId: 'x', artifactId: 'app', children: [
  { groupId: 'com.corp', artifactId: 'micro-security-starter', children: [{ groupId: 'com.corp', artifactId: 'lib', children: [{ groupId: 'javax.annotation', artifactId: 'javax.annotation-api' }] }] },
  { groupId: 'org.springframework.boot', artifactId: 'spring-boot-starter-test', children: [{ groupId: 'javax.annotation', artifactId: 'javax.annotation-api' }] },
  { groupId: 'io.inherited', artifactId: 'from-parent', children: [{ groupId: 'javax.xml.bind', artifactId: 'jaxb-api' }] },
] };

test('D4 fix: exclusions are added to the direct dependencies that bring the artifact; inherited paths are reported', () => {
  const pom = new PomFile('pom.xml', POM);
  const plan = planExclusions(pom, TREE, ['javax.annotation:javax.annotation-api', 'javax.xml.bind:jaxb-api']);
  assert.deepEqual(plan.add, [{ direct: 'com.corp:micro-security-starter', exclude: 'javax.annotation:javax.annotation-api' }, { direct: 'org.springframework.boot:spring-boot-starter-test', exclude: 'javax.annotation:javax.annotation-api' }]);
  assert.match(plan.notFixable[0]!.reason, /inherited/);
  const out = applyExclusions(pom, plan.add);
  const again = new PomFile('pom.xml', out.text);
  const ex = (g: string, a: string) => again.findDependency(g, a, 'dependencies')!.el.children.find((c) => c.name === 'exclusions')!.children.map((x) => x.children.find((c) => c.name === 'artifactId')!.text);
  assert.deepEqual(ex('com.corp', 'micro-security-starter'), ['javax.annotation-api']);
  assert.deepEqual(ex('org.springframework.boot', 'spring-boot-starter-test'), ['mockito-core', 'javax.annotation-api']);
  assert.equal(applyExclusions(again, plan.add).text, out.text, 'idempotent');
});
