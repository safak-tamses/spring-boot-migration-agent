import type { NodeFileSystem } from '../util/fs.js';
import { ga, type PomFile } from '../pom/pom-file.js';

export interface Finding { rule: string; file: string; line: number; text: string }
export interface Inventory {
  modules: string[];
  files: { sources: string[]; tests: string[]; resources: string[]; poms: string[]; infra: string[]; ci: string[] };
  dependencies: string[];
  technologies: string[];
  findings: Finding[];
  counts: Record<string, number>;
}

interface Rule { id: string; files: RegExp; pattern: RegExp }

/** Inventory rules: stable ids referenced by checklist detectors and residual scans. */
export const INVENTORY_RULES: Rule[] = [
  { id: 'javax-ee', files: /\.(java|kt)$/, pattern: /^\s*import\s+javax\.(persistence|servlet|validation|transaction|ws\.rs|inject|jms|mail|websocket|el|faces|annotation\.(PostConstruct|PreDestroy|Resource|security))\b/ },
  { id: 'security-legacy', files: /\.(java|kt)$/, pattern: /WebSecurityConfigurerAdapter|\.antMatchers\(|\.mvcMatchers\(|\.authorizeRequests\(|@EnableGlobalMethodSecurity/ },
  { id: 'spring-factories-autoconfig', files: /META-INF\/spring\.factories$/, pattern: /EnableAutoConfiguration/ },
  { id: 'property-renames-30', files: /application[^/]*\.(properties|ya?ml)$/, pattern: /spring\.redis\.|management\.metrics\.export\.|server\.max-http-header-size|spring\.data\.cassandra\.|management\.trace\.http/ },
  { id: 'hibernate', files: /\.(java|kt)$/, pattern: /^\s*import\s+org\.hibernate\.|@Type\(\s*type\s*=/ },
  { id: 'trailing-slash', files: /\.(java|kt)$/, pattern: /setUseTrailingSlashMatch|@(Get|Post|Put|Delete|Request)Mapping/ },
  { id: 'constructor-binding', files: /\.(java|kt)$/, pattern: /org\.springframework\.boot\.context\.properties\.ConstructorBinding|@ConstructorBinding/ },
  { id: 'sleuth', files: /\.(java|kt|properties|ya?ml)$/, pattern: /org\.springframework\.cloud\.sleuth|spring\.sleuth\./ },
  { id: 'httpclient4', files: /\.(java|kt)$/, pattern: /^\s*import\s+org\.apache\.http\./ },
  { id: 'handler-interceptor-adapter', files: /\.(java|kt)$/, pattern: /HandlerInterceptorAdapter/ },
  { id: 'httptrace', files: /\.(java|kt|properties|ya?ml)$/, pattern: /HttpTraceRepository|InMemoryHttpTraceRepository|management\.trace\.http|httptrace/ },
  { id: 'mockbean', files: /\.(java|kt)$/, pattern: /@MockBean|@SpyBean/ },
  { id: 'parameter-name-discoverer', files: /\.(java|kt)$/, pattern: /LocalVariableTableParameterNameDiscoverer/ },
  { id: 'boot-loader', files: /(Dockerfile[^/]*|\.sh|\.ya?ml|Jenkinsfile)$/, pattern: /org\.springframework\.boot\.loader\.(JarLauncher|WarLauncher|PropertiesLauncher)/ },
  { id: 'graceful-shutdown', files: /application[^/]*\.(properties|ya?ml)$/, pattern: /server\.shutdown|spring\.lifecycle\.timeout-per-shutdown-phase/ },
  { id: 'undertow', files: /\.(java|kt)$/, pattern: /io\.undertow|UndertowServletWebServerFactory/ },
  { id: 'jackson', files: /\.(java|kt)$/, pattern: /^\s*import\s+com\.fasterxml\.jackson\.(databind|core)\./ },
  { id: 'test-slices', files: /\.(java|kt)$/, pattern: /@(WebMvcTest|DataJpaTest|JsonTest|RestClientTest|WebFluxTest|AutoConfigureMockMvc)|TestRestTemplate/ },
  { id: 'spring-batch', files: /\.(java|kt)$/, pattern: /org\.springframework\.batch\./ },
  { id: 'spring-retry', files: /\.(java|kt)$/, pattern: /org\.springframework\.retry\.|@EnableRetry|@Retryable/ },
  { id: 'message-converters', files: /\.(java|kt)$/, pattern: /HttpMessageConverters|extendMessageConverters|configureMessageConverters/ },
  { id: 'nullability', files: /\.(java|kt)$/, pattern: /org\.springframework\.lang\.(Nullable|NonNull)|javax\.annotation\.Nonnull/ },
  { id: 'persistence-props', files: /application[^/]*\.(properties|ya?ml)$/, pattern: /spring\.data\.mongodb\.|spring\.session\.|spring\.jpa\.|spring\.dao\./ },
  { id: 'elasticsearch-restclient', files: /\.(java|kt)$/, pattern: /org\.elasticsearch\.client\.RestClient|RestClientBuilderCustomizer/ },
  { id: 'launch-script', files: /pom\.xml$/, pattern: /<executable>true<\/executable>|<embeddedLaunchScript>|<loaderImplementation>CLASSIC/ },
  { id: 'layertools', files: /(Dockerfile[^/]*|\.sh|\.ya?ml)$/, pattern: /jarmode=layertools|-Djarmode=layertools/ },
  { id: 'config-client', files: /application[^/]*\.(properties|ya?ml)$|bootstrap[^/]*\.(properties|ya?ml)$/, pattern: /spring\.cloud\.config\.|spring\.config\.import\s*[:=]\s*.*configserver/ },
];

const DEP_TECH: [RegExp, string][] = [
  [/^org\.springframework\.cloud:/, 'spring-cloud'],
  [/spring-cloud-starter-sleuth|spring-cloud-sleuth/, 'sleuth'],
  [/springfox/, 'springfox'],
  [/spring-boot-starter-security|spring-security/, 'security'],
  [/hibernate|spring-boot-starter-data-jpa/, 'hibernate'],
  [/spring-boot-starter-batch|spring-batch/, 'batch'],
  [/spring-boot-starter-undertow/, 'undertow'],
  [/spring-cloud-config-server/, 'config-server'],
  [/spring-cloud-starter-config|spring-cloud-config-client/, 'config-client'],
  [/openfeign/, 'feign'],
  [/spring-boot-starter-web\b|spring-boot-starter-web$|spring-webmvc/, 'web'],
  [/spring-boot-starter-webflux/, 'webflux'],
  [/spring-boot-starter-actuator/, 'actuator'],
  [/spring-retry/, 'retry'],
  [/testcontainers|spring-boot-docker-compose/, 'testcontainers'],
  [/mongodb/, 'mongodb'],
  [/elasticsearch/, 'elasticsearch'],
  [/kafka/, 'kafka'],
  [/org\.apache\.httpcomponents:httpclient$/, 'httpclient4'],
  [/kotlin-stdlib/, 'kotlin'],
  [/spring-boot-properties-migrator/, 'properties-migrator'],
];

const INFRA = /(^|\/)(Dockerfile[^/]*|docker-compose[^/]*\.ya?ml|Chart\.yaml|values[^/]*\.ya?ml|.*k8s.*\.ya?ml|.*deployment[^/]*\.ya?ml|.*\.sh|Procfile|manifest\.ya?ml)$/i;
const CI = /(^|\/)(Jenkinsfile|\.gitlab-ci\.yml|azure-pipelines\.yml|\.github\/workflows\/[^/]+\.ya?ml|bitbucket-pipelines\.yml|\.travis\.yml)$/;

export async function scanFiles(fs: NodeFileSystem, files: string[], rules: Rule[]): Promise<Finding[]> {
  const out: Finding[] = [];
  for (const file of files) {
    const applicable = rules.filter((r) => r.files.test(file));
    if (!applicable.length) continue;
    const lines = (await fs.read(file)).split(/\r?\n/);
    lines.forEach((text, i) => {
      for (const r of applicable) if (r.pattern.test(text)) out.push({ rule: r.id, file, line: i + 1, text: text.trim().slice(0, 200) });
    });
  }
  return out.sort((a, b) => a.file.localeCompare(b.file) || a.line - b.line || a.rule.localeCompare(b.rule));
}

export async function projectFiles(fs: NodeFileSystem): Promise<string[]> {
  return fs.walk((rel) => !/\.(class|jar|war|png|jpg|gif|ico|zip|gz)$/i.test(rel));
}

/** F0.4: deterministic, ordered repository inventory. */
export async function scanInventory(fs: NodeFileSystem, poms: PomFile[], modules: string[]): Promise<Inventory> {
  const all = await projectFiles(fs);
  const sources = all.filter((f) => /\/src\/main\/(java|kotlin)\/|^src\/main\/(java|kotlin)\//.test(f));
  const tests = all.filter((f) => /(^|\/)src\/test\/(java|kotlin)\//.test(f));
  const resources = all.filter((f) => /(^|\/)src\/(main|test)\/resources\//.test(f));
  const infra = all.filter((f) => INFRA.test(f));
  const ci = all.filter((f) => CI.test(f));
  const deps = [...new Set(poms.flatMap((p) => p.allDependencies().map((d) => ga(d))))].sort();
  const tech = new Set<string>();
  for (const d of deps) for (const [re, t] of DEP_TECH) if (re.test(d)) tech.add(t);
  if (poms.some((p) => p.parent()?.artifactId?.startsWith('spring-cloud'))) tech.add('spring-cloud');
  const findings = await scanFiles(fs, all, INVENTORY_RULES);
  if (findings.some((f) => f.rule === 'config-client')) tech.add('config-client');
  if (findings.some((f) => f.rule === 'sleuth')) tech.add('sleuth');
  const counts: Record<string, number> = {};
  for (const f of findings) counts[f.rule] = (counts[f.rule] ?? 0) + 1;
  return { modules, files: { sources, tests, resources, poms: poms.map((p) => p.path), infra, ci }, dependencies: deps, technologies: [...tech].sort(), findings, counts };
}

export const JAVA_RISK_RULES: Rule[] = [
  { id: 'sun-internal', files: /\.(java|kt)$/, pattern: /^\s*import\s+(sun\.|com\.sun\.(?!net\.httpserver))/ },
  { id: 'jaxb', files: /\.(java|kt)$/, pattern: /^\s*import\s+javax\.xml\.bind\./ },
  { id: 'nashorn', files: /\.(java|kt)$/, pattern: /jdk\.nashorn|getEngineByName\("(nashorn|javascript|js)"\)/ },
  { id: 'security-manager', files: /\.(java|kt)$/, pattern: /System\.(get|set)SecurityManager|AccessController\./ },
  { id: 'finalize', files: /\.(java|kt)$/, pattern: /protected\s+void\s+finalize\s*\(/ },
  { id: 'thread-stop', files: /\.(java|kt)$/, pattern: /\.stop\(\)\s*;.*Thread|Thread\.currentThread\(\)\.stop/ },
  { id: 'obsolete-jvm-option', files: /(pom\.xml|Dockerfile[^/]*|\.sh|\.ya?ml|jvm\.config)$/, pattern: /-XX:(\+|-)?(UseConcMarkSweepGC|MaxPermSize|PermSize|\+AggressiveOpts|UseParNewGC)|--illegal-access/ },
  { id: 'add-opens', files: /(pom\.xml|jvm\.config|Dockerfile[^/]*|\.sh)$/, pattern: /--add-(opens|exports)/ },
];

export const INFRA_RISK_RULES: Rule[] = [
  { id: 'loader-class', files: /.*/, pattern: /org\.springframework\.boot\.loader\.(JarLauncher|WarLauncher|PropertiesLauncher)/ },
  { id: 'layertools', files: /.*/, pattern: /jarmode=layertools/ },
  { id: 'launch-script', files: /(pom\.xml|\.sh|\.service)$/, pattern: /<executable>true<\/executable>|\/etc\/init\.d\// },
  { id: 'shutdown-timeout', files: /\.(ya?ml|properties)$/, pattern: /terminationGracePeriodSeconds|timeout-per-shutdown-phase|server\.shutdown/ },
  { id: 'health-probe', files: /\.(ya?ml)$/, pattern: /(liveness|readiness)Probe|\/actuator\/health/ },
  { id: 'java-base-image', files: /Dockerfile[^/]*$/, pattern: /^\s*FROM\s+.*(jdk|jre|java|temurin|corretto|openjdk)/i },
  { id: 'loader-path', files: /.*/, pattern: /-Dloader\.path|LOADER_PATH/ },
];
