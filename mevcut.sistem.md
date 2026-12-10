# Mevcut Spring Boot Upgrade Agent — Detaylı İşleyiş Analizi
 
- **Belge tarihi:** 10 Aralık 2026
- **İncelenen uygulama:** `spring-boot-migration-agent/`
- **Amaç:** Yeni bir terminal deneyimi geliştirilmeden önce mevcut uygulamanın gerçek mimarisini, tüm upgrade fazlarını, 61 adımı, kapı kriterlerini, insan/model sınırlarını ve kalıcı çıktıları tarif etmek.
- **İnceleme sınırı:** Kaynak runbook, core/CLI/VS Code kaynakları ve ilgili gate testleri statik olarak karşılaştırıldı. Bu belge uygulama kodu veya test değiştirmez. Kaynak/test uyuşmazlıkları ayrıca işaretlenmiştir; burada testlerin çalıştırıldığı iddia edilmez.
- **Taşınabilirlik:** Aşağıdaki kaynak yolları incelenen uygulamadaki dosyaları tanımlamak içindir. Bu belgenin açıklamaları ilgili kaynak kod olmadan da okunabilir; dosya yolları canlı bağlantı değildir ve belgeyi anlamak için açılmaları gerekmez.
 
## 1. Kısa sonuç
 
Mevcut ürün tek başına bir sohbet arayüzü değildir. Maven projesini ölçen, politikadan yükseltme zinciri çıkaran, her adım için kanıt toplayan, faz kapılarında durabilen ve insan onayı gerektiren bir **deterministik Spring Boot yükseltme motorudur**. Aynı core şu yüzeylerden kullanılabilir:
 
1. `packages/core/`: politika, POM/Java/envanter incelemesi, planlama, komut yürütme sınırları, Confluence/Artifactory istemcileri, engine, gate’ler, kanıt ve rapor.
2. `packages/cli/`: `sbu` komut satırı. Başlatma, hedef seçme, bilgi/approval yönetme, fazları çalıştırma, rapor ve durum görüntüleme işlevleri.
3. `packages/vscode/`: Activity Bar dashboard’ı, iş listesi, developer action ve approval görünümleri, komutlar ve salt okunur `@springup` sohbeti.
 
Akış, politika duraklarına göre `J1 ... Jn` şeklinde **ara sıçramaları atlamadan** yürür. Her sıçrama için F1–F7; proje genelinde bir kez F0 başlangıç analizi ve F8 kapanış çalışır. Planlanan faz ve adımların bir kısmı proje/teknoloji/politika koşuluna bağlı olarak açıkça `NotApplicable` olabilir.
 
**Önemli:** Runbook ve gate testleriyle mevcut evaluator kodu arasında aşağıda açıklanan davranış farklılıkları vardır. Yeni bir istemci bu kapıları yeniden tanımlamamalı veya “başarılı” varsaymamalıdır; uygulama öncesi bu farkların hangisinin yürürlükteki sözleşme olduğuna karar verilmelidir.
 
## 2. Dosya referanslarının içeriği ve uygulama akışı
 
Bu belge, aşağıdaki dosyaların davranışını metin içinde açıklar; anlaşılmak için kaynak dosyaların açılması gerekmez. Kod yolları yalnızca incelenen uygulamadaki yeri belirtir. Bu analiz dosyası plan klasörüyle birlikte taşındığında dış kaynak bağlantılarına bağımlı kalmamalıdır.
 
Önce üç farklı kaydı ayırmak gerekir:
 
- **Runbook:** Uygulanacak faz/step/gate/checklist kimlikleri ve insan tarafından okunur sözleşme.
- **Registry definition:** Her step için `tool`, argüman üretimi, koşullu uygulanabilirlik ve beklenen kanıt; her gate/checklist maddesi için kayıt ve uygulanabilirlik.
- **Executor/evaluator:** Step’in gerçek çalıştırdığı işlem ve gate’in ölçülmüş kanıta verdiği sonuç.
 
Plan derleyicisi bu kayıtları birleştirip hash’li bir `UpgradePlan` oluşturur. Engine planı yürütür; executor sonucu ve toplanan kanıt gate evaluator’a verilir. Bu yüzden bir runbook satırının bulunması tek başına aynı davranışın kodda doğru uygulandığını kanıtlamaz. §9’daki gate farkları bu ayrımın somut örneğidir.
 
### 2.1 Ürün README’si ve yürütülebilir runbook
 
**`spring-boot-migration-agent/README.md` — ürünün operasyon özeti**
 
- Node.js 24 LTS/npm ile kurulum, `npm ci`, `npm run verify` ve VS Code paketleme akışını açıklar.
- CLI için `sbu init` kullanımını ve örnek policy placeholder’larının bilerek tamamlanmamış olduğunu belirtir.
- Desteklenen kapsamı Maven/reactor, parent/BOM/corporate parent, pin’li zincir, opsiyonel Confluence/Artifactory ve yapılandırılmış model/gateway olarak sınırlar; Gradle ve otomatik deployment yoktur.
- Rapor/kanıtların `.spring-upgrade/` altında tutulduğunu, push ve PR yaratmanın geliştirici işi olduğunu söyler.
- Tek mutating process tavsiyesi, cross-process lock bulunmaması, model bütçesinin sınırları ve gerçek servis/deployment doğrulamasının testlerden çıkarılamayacağı gibi işletim risklerini listeler.
 
**`docs/runbook/spring-boot-upgrade-runbook.v2.1.md` — yürütme sözleşmesi**
 
- Parser tarafından yapılandırılmış runbook modeline dönüştürülür; sıradan bir rehber metni değildir.
- Faz başlıkları, 61 step kimliği, 37 gate kriteri, step tag’leri/kanıt dosyaları, 38 geçiş checklist’i ve slot referanslarını tanımlar.
- R1–R14 sırası/commit/kanıt/onay/LLM/çevre/temiz-tree/secret/cost sınırlarını; D1–D6 dependency kurallarını; IN-01…IN-13 girdilerini ve CONF slotlarını tarif eder.
- F0/F1–F7/F8 tabloları analizde §6’da step step yeniden anlatılmıştır; checklist başlıkları §7’de, slotlar §8’de, kurallar §11’dedir.
- Runbook değişirse hash değişir ve var olan plan stale olur. Kaynağın içinde bulunmayan veya registry ile eşleşmeyen bir step/gate kodu çalıştırılamaz.
 
### 2.2 CLI giriş noktası, bağlamı ve terminal IO
 
**`packages/cli/src/bin/sbu.ts` — proses bootstrap’ı**
 
- `processIo()` ile gerçek stdin/stdout/stderr adapter’ını kurar.
- SIGINT için `AbortController` kullanır. İlk Ctrl+C engine’e cancellation sinyali verir; ikinci Ctrl+C proses kodunu 130 ile sonlandırır.
- `main()` sonucunu CLI exit code olarak `process.exitCode`’a taşır.
 
**`packages/cli/src/main.ts` — komut yönlendiricisi**
 
- `COMMANDS` tablosunda `init`, `targets`, `target`, `inputs`, `knowledge`, `run`, `status`, `todo`, `actions`, `guide`, `approvals`, `approve`, `explain`, `report`, `versions`, `models`, `cost`, `restart`, `recover`, `verify-registry` komutlarını ve her komutun opsiyonlarını tanımlar.
- Önce `help`/`version` gibi özel girdileri işler; sonra komut adını bulur, global ve komut özel argümanlarını `parseArgs` ile doğrular ve `CliContext` oluşturur.
- Bilinmeyen komut ve hatalı argümanda kullanım metni verir. Komut hatalarını `SbuError` koduyla gösterir; `CANCELLED` için 130, diğer hatalar için 1 döndürür.
- Yeni wizard’ın doğru giriş noktası bu yönlendiricidir: komut eklenmeli, mevcut `sbu` komutları korunmalı ve `sbu help wizard` de aynı tanımdan üretilmelidir.
 
**`packages/cli/src/runtime.ts` — ortak komut bağlamı**
 
- `GLOBAL_OPTIONS` repo, policy, runbook, knowledge dizini, secrets içermemesi gereken LLM settings yolu, model-small/default, Confluence içeriği, Artifactory token’ı, JSON, `--yes`, karar veren kişi ve help seçeneklerini tanımlar.
- `composeOptionsOf` CLI/env seçeneklerini core’un `ComposeOptions` şekline çevirir; Artifactory token’ı varsa mevcut CLI tasarımında doğrudan option veya env’den alır.
- `createContext` compose sonucunu lazy/cached tutar ve testte sahte `compose` bağımlılığı verilebilmesini sağlar. Wizard için önemli test seam’i budur.
- `currentReport`, `currentTodo`, `todoContext` raporu ve todo’yu aynı core modelinden oluşturur; knowledge cache/lock ve onay sayısını da todo bağlamına katar.
- `matchId` approval/developer-action kimliklerinde exact eşleşme veya yeterince uzun tekil prefix araması yapar.
 
**`packages/cli/src/args.ts` — ortak argüman parser’ı**
 
- String/boolean/list opsiyon türleri, alias, positional argüman, inline `--x=value`, `--no-x` boolean biçimi, tekrarlı liste ve parse hata listesini işler.
- Wizard’ın yeni bir parser yazması gerekmez; ana komuta eklenirse bu dosyanın mevcut kuralları ve global option davranışı korunur.
 
**`packages/cli/src/io.ts` — mevcut terminal soyutlaması**
 
- `CliIo` out/err, env/cwd, `interactive` ve opsiyonel `confirm` sağlar; `interactive`, stdin ve stdout’un TTY olmasına bağlıdır.
- `processIo.confirm` `readline/promises` ile yalnız yes/no sorar. Mevcut IO’da metin seçme veya maskeli secret prompt API’si yoktur.
- Dolayısıyla wizard’ın prompt sınırı ayrıca enjekte edilebilir olmalı; maskeli prompt’u bu mevcut `confirm` fonksiyonu varmış gibi varsaymamalı ve TTY yokken interaktif soru sormamalıdır.
- `table` sadece terminal tablosu biçimlendirir; iş/validation kararı vermez.
 
### 2.3 CLI komutlarının mevcut işleyişi
 
**`packages/cli/src/commands/setup.ts` — init, hedef ve kullanıcı girdileri**
 
- `cmdInit`, root `policy.yaml` veya `.spring-upgrade/policy.yaml` zaten varsa değiştirmez; yoksa CLI’ye gömülü örnek policy’yi yazar. Örnekteki placeholder’lar onaylı pin yerine geçmez.
- `bootCatalog`, `openCatalog` üzerinden Spring Boot BOM metadata’sını okur; refresh başarısız olursa cache’teki değeri kullanıp uyarı döndürür. Başarılı sorgu sonrası catalog cache’ini kaydeder.
- `loadTargets`, mevcut Boot sürümünü POM’lardan saptar, catalog durumunu alır ve `targetOptions(policy,current,bootCatalog)` ile seçilebilirlik/tavsiye edilen hedef/jump/Java/Cloud/pin bilgisini core’a hesaplatır.
- `cmdTargets` bunu tablo veya JSON olarak gösterir; Artifactory yokluğu ya da pin’in repoda olmaması “pin değiştir” anlamına gelmez.
- `cmdTarget` seçimi `selectTarget` ile doğrular ve mevcut `user-inputs.json` içine `targetBoot` yazar; daha önce plan lock’ı varsa baseline’ı yeniden ele alma uyarısı verir.
- `cmdInputs` IN-01/09/11 gibi desteklenen kullanıcı alanlarını mevcut `UserInputsPatch` ve `writeUserInputs` ile kaydeder, sonra aynı schema ile geri okur. Yeni bir paralel wizard input dosyası mevcut tasarıma uymaz.
 
**`packages/cli/src/commands/knowledge.ts` — senkronizasyon ve onay ayrımı**
 
- `prepareKnowledge` `syncKnowledge` çağırır; progress/warning basabilir ve mevcut LLM runtime ile skill enrichment isteyebilir.
- `knowledge sync/refresh` Confluence token/cache durumunu bildirir; local Markdown varsa Confluence olmadan da skill üretimi olabilir.
- `knowledge propose` knowledge öğeleri ve slot binding önerileri için approval talepleri açar. `knowledge status` bekleyen/rejected/approved durumları gösterir; `knowledge lock` yalnız settle edilmiş/onaylı bilgileri lock’a yazar.
- `knowledge info` URL/token mevcudiyetini ve cache manifest’ini raporlar fakat token değerini yazdırmaz; `clear` Confluence cache’ini siler.
- Bu nedenle “Confluence’a bağlandı/rehber sayfası bulundu” ile “onaylı knowledge plan için kullanılabilir” farklı durumdur.
 
**`packages/cli/src/commands/run.ts` — engine yürütme/resume**
 
- `cmdRun` core’u compose eder; varsayılan olarak Confluence konfigüre ise `prepareKnowledge(...,'auto')` yapar. Token/slot yoksa bunu bildirir; engine’in eksik CONF slotunu bloklama kuralını değiştirmez.
- Sonra `openEngine` çağırır ve `--next`, `--until <F#|J#/F#>` veya sonuna kadar çalıştırma seçimini `RunUntil` biçimine çevirir.
- Engine event’lerini phase-start/end, step-start/end, gate, commit ve warning olarak kullanıcıya aktarır; sonunda engine report’tan blocking developer actions gösterir.
- `cmdStatus` engine state, plan hash, next step, todo, model ve cost’u birleştirir.
- `cmdRestart` yalnız `Failed` fazı gerekçeyle reset/restart eder. `cmdRecover` work branch üzerindeki tamamlanmamış changeset’i reset eder; `--yes` ya da interaktif onay ister.
 
**`packages/cli/src/commands/info.ts` — rapor, katalog, model, approval ve usage**
 
- `cmdActions` ve `cmdGuide` rapordaki developer action’ları listeler, konuma götürülebilir talimatları ve varsa guide model slotunu sunar. `cmdApprovals`/`cmdApprove` doğrudan engine approval store’una bağlanır; karar `approved`/`rejected`, not ve required alanları doğrulanır.
- `cmdExplain` mevcut `UpgradeReport` ve varsa explain model slotunu kullanır; model yanıtı rapor/evidence referanslarına dayanır.
- `cmdReport` aynı `writeReport` API’sini kullanarak JSON, Markdown veya PR açıklamasını gösterir; kayıtlı rapor artefact’ları motor raporuyla aynıdır.
- `cmdVersions`, policy pin’lerini Artifactory catalog’un informational sürümleriyle karşılaştırır; sonuçların sürüm kararını değiştirmediğini açıkça söyler. Corporate pinleri varsa knowledge lock’tan ekler.
- `cmdModels` policy mode/provider/allowlist ve `SelectableProvider.describe()` small/default model tier’lerini gösterir; provider tanımlı değilse sahte catalogue oluşturmaz.
- `allRecords` core `LlmRecordStore` üzerinden phase LLM, explain, guide ve skillify kayıtlarını okur.
- `cmdCost` bu kayıtları `summarizeCost` ile slot/model bazında calls/input/output/estimated/cost olarak toplar; fiyat yoksa veya model pricing kapsamı dışındaysa cost unavailable olarak kalır.
- Bu komutlar yeni wizard’ın kendi approval/report/model/cost formatı üretmesi yerine mevcut ID’leri ve kayıtları kullanması için referanstır.
 
### 2.4 Core runtime composition: servislerin nasıl hazırlanması
 
**`packages/core/src/node/compose.ts` — `composeServices` ve factory’ler**
 
1. `repoRoot`, `cwd`, env ve logger’ı seçer; proje köküne bağlı `NodeFileSystem` kurar.
2. `locatePolicy` önce açık `--policy` yolunu, yoksa sırayla root `policy.yaml` ve `.spring-upgrade/policy.yaml` dosyalarını arar. `packages/core/src/policy/load.ts` YAML’i parse edip `POLICY_SCHEMA` ile doğrular, varsayılanları uygular, version/pin ve URL kurallarını kontrol eder ve policy text/hash bilgisini `LoadedPolicy` olarak döndürür. Placeholder içeren alan her zaman hatalı değildir; fakat planın ihtiyaç duyduğu bir pin/JDK/tool alanı placeholder veya eksikse planlama durur.
3. `defaultRegistry()` oluşturur. Açık runbook varsa `packages/core/src/runbook/parse.ts` ile parse eder; aksi durumda `packages/core/src/runbook/embedded.ts` içindeki üretilmiş/gömülü modelden başlar. Confluence runbook’u açıksa `packages/core/src/confluence/special.ts` içinden okunur, parse edilir ve registry uyumu kontrol edilir; geçersiz içerik seçilebilir runbook’un yerini alamaz. Prompt override’ları da Confluence/local kaynaklardan yüklenebilir.
4. `NodeHost`, `NodeProcessRunner`, `Exec`, `NodeAppRunner` ve `GitOps` kurar. Maven çağrıları core’un izin verilen komutları ve policy parametreleri üzerinden çalışır; arbitrary model command execution yolu değildir.
5. Yerel knowledge source ve varsa `knowledge.lock.json` hash’lerini okur; source değişmiş knowledge stale olarak işaretlenebilir.
6. LLM settings’i CLI/env/file policy’den çözer, `ModelSelection`’ı policy `allowedModels` listesine bağlar, seçili provider/runtime/prompt/pricing bilgilerini üretir. `packages/core/src/llm/models.ts` model tier seçimini ve glob allowlist’ini uygular; `packages/core/src/llm/factory.ts` provider/settings’i kurar; slot çağrısı, record/replay ve budget ise LLM runtime/slot runner katmanındadır.
7. Confluence ve Artifactory URL/auth ayarlarını policy + in-memory override ile validate eder. Credential için `undefined` “env’den al”, açık credential “o oturumda kullan”, `null` “disable” anlamına gelebilir. Artifactory Maven `settings.xml` içinden uygun server credential’ını da okuyabilir.
8. Sonuçta `Composed` nesnesi policy, filesystem, services, registry, runbook, knowledge, model, Confluence ve Artifactory durumunu taşır.
 
`packages/core/src/artifactory/catalog.ts` `VersionCatalog` cache’ini base URL + repository ile scope’lar; `get(ga)` cache veya remote metadata’dan sürümleri okur, `refresh` remote sorgu ister ve `save()` yalnız dirty cache’i `.spring-upgrade/cache/artifactory.json` içine yazar. `patchesOf` catalog’dan minor patch listesini filtreler; bu catalog yalnız availability bilgisidir, policy pin’ini değiştirmez.
 
`packages/core/src/confluence/sync.ts` Confluence scope hash’ini/cache manifest’ini kontrol eder; `auto` geçerli cache varsa onu kullanır, `refresh` remote liste/sayfa içeriğini çeker, markdown/manifest/special pages/skills üretir. Token yoksa önceki cache stale/usable durumunu bildirir veya `needs-token` döndürür. Synced content proposal/approval/lock aşamalarından ayrı olduğundan senkronizasyon approval anlamına gelmez.
 
Bu dosyanın dışa açtığı başlıca reuse noktaları `composeServices`, `locatePolicy`, `openCatalog`, `syncKnowledge`, `openEngine` ve `openKnowledgeSession`’dır. Wizard yeni HTTP/client/policy parser yazmak yerine bu factory’leri kullanmalıdır. `ComposeOptions.confluenceCredentials` ve `artifactoryCredentials` session’da kullanılabilir; bu interface bunları diske yazmaz.
 
### 2.5 Planlama: hedeflerden hash’li phase plan üretimi
 
**`packages/core/src/planner/jumps.ts` — `deriveJumps`**
 
- F0.2’den çözülmüş current/target Boot, policy `chain.stops/allowedTargets`, `KnowledgeView` ve `ProjectFacts` alır.
- Hedef stop/allowlist içinde mi doğrular. Downgrade ve current minor’a aynı hedef seçimini hata yapar.
- `stopsBetween` üzerinden her ara minor’u sırasıyla üretir; `J1`, `J2` gibi ID verir.
- Her sıçrama için from/to minor ve version, exact Boot/source pin, recipe key ve recipe listesi, Spring Cloud train/minimumu, Java öncesi/sonrası/gereksinimi, rewrite Java, Java migration recipes, banned dependency, coordinate swaps ve ilgili checklist key’ini hesaplar.
- Cloud kullanan projede gerekli train yoksa, target pin/source pin/recipe yoksa veya Cloud train minimumdan düşükse plan problemi döndürür. Bu hesaplama öneri değildir; ileride plan derlemesi tarafından doğrulanır.
 
**`packages/core/src/planner/compile.ts` — `compilePlan`**
 
- Runbook ve registry parity’sini doğrular; unresolved knowledge conflict/stale kaynak varsa planı reddeder.
- Envanter ve inputs’tan `ProjectFacts` çıkarır; sonra `deriveJumps` ile sıçramaları hesaplar.
- Gerekli policy path’leri, JDK home’ları, Maven desteğini, Boot source kind’ini, LLM mode ve policy tool version eşleşmesini, CR zorunluluğunu, deployment ceiling’ini ve corporate parent pin’lerini doğrular.
- `SLOT_SPECS`’ten required-at-phase listesi çıkarır. F0 slot eksikliği planı bloke eder; sonraki faz slotları warning olarak kaydedilip faz öncesi blocker olabilir. Teknoloji/jump koşullu slotlar (Config Server, Sleuth tracing vb.) yalnız gerektiğinde istenir; optional slotlar planı bloklamaz.
- Runbook phase + registry `StepDef` birleştirerek her step için applicability, reason, tool, args, expected evidence ve remeasure flag üretir; her gate’in applicability’sini de planlar.
- Checklist maddelerini detector’lardan geçirip severity, applicability, initial finding count ve çözüm token’larıyla `PlanJump` içine alır.
- Sorun varsa `PLAN_INVALID` döndürür. Başarılı planda runbook/policy/knowledge/inputs/inventory hash’lerini ve engine version’ı kaydeder; kanonik JSON hash’i `planHash` olur. Sonradan bu girdiler değişirse plan stale sayılır.
 
**`packages/core/src/planner/needed.ts` — gerekli policy/JDK alanlarının daraltılması**
 
- `neededJavaReleases` current Java’yı, her sıçramanın Java before/after değerlerini ve Rewrite’ın kullanacağı JDK’yı tek sıralı kümede toplar.
- `neededPolicyPaths` bütün policy dosyasını körlemesine zorunlu tutmaz. Planın gerçek sıçrama ve envanterine göre Maven/OpenRewrite tool pin’lerini, gerekli JDK home’larını, Boot/Cloud pin’lerini, projede kullanılan minimum dependency’leri ve yalnız version alanı kullanılan coordinate swap kurallarını listeleyip planın çözülmesi gereken policy alanlarını belirler.
- Bunun sonucu olarak kullanılmayan bir coordinate için policy minimumu istemek yerine yalnız gerçek build’de bulunan coordinates doğrulanır; her hedef için kullanılan Boot/Cloud/Java/recipe alanları yine exact olmalıdır.
 
### 2.6 Registry: planlanan adım ile çalıştırılan kodu eşleştirme
 
**`packages/core/src/registry/index.ts`**
 
- `registry/steps/f0.ts ... f8.ts` dosyalarından `STEP_DEFS`, `registry/gates.ts` içinden `GATE_DEFS`, `registry/checklist.ts` içinden checklist tanımlarını birleştirir.
- Her phase için definition saklar; F2 yalnız target Java source Java’dan büyükse uygulanır.
- `checkRegistry` runbook’taki step/gate/checklist ID’lerini kayıtlı ID’lerle karşılaştırır. Engine’e implementation listeleri verildiğinde executor/evaluator ID’lerini de kıyaslar; missing/extra ID varsa `assertRegistry` hata üretir.
 
**`packages/core/src/registry/steps/f0.ts ... f8.ts`**
 
- Bu dosyalar gerçek Maven/POM işlemi çalıştırmaz. Her biri step ID’sini bir `tool` adına bağlar, runbook argümanlarını policy/input/fact’lerden üretir ve koşul geçmiyorsa nedenli `NotApplicable` sonucu verir.
- F0/F1–F8 plan tabloları bu tanımların kullanıcıya dönük karşılığıdır. Örnek: F2.3 Java recipe kapalıysa `skip`; F4.1 Cloud yoksa `skip`; F6.6 startup mümkün değilse manual evidence türü; F8.2 LLM kapalıysa template.
- `remeasure` bir onarım/resume sonrasında aynı step’i tekrar çalıştırmak gerekip gerekmediğini belirtir. Bu flag engine resume akışında önemlidir.
 
**`packages/core/src/registry/steps/shared.ts`, `registry/facts.ts`, `registry/types.ts`**
 
- `shared.ts` sıçrama bağlamını zorunlu kılan `jumpOf`, Maven lifecycle argüman üretimi, startup args, OpenRewrite artifact listesi, enterprise parent target ve Java/Boot minimumlarını birleştirme gibi tekrar kullanılan planlama yardımcılarını içerir.
- `facts.ts` envanter/inputs/policy’den “Cloud kullanılıyor mu, Config Server var mı, hangi dependencies mevcut, hangi minimum coordinate uygulanabilir, JDK hangi dosyalarda anılıyor?” gibi plan koşullarını çıkarır.
- `types.ts` `PlanContext`, `JumpFacts`, `StepDef`, `GateCriterionDef`, `PhaseDef`, uygulanabilir/skip sonuçları için typed sözleşmedir.
 
**`packages/core/src/registry/checklist.ts` — checklist detector’ları**
 
- Her M30/M35/M40/M41 öğesini inventory finding, dependency/technology, POM/compiler ayarı veya onaylı property rename’leriyle eşleştirir.
- Detector sonucu `applicable`, N/A gerekçesi ve başlangıç bulgu sayısıdır. Örneğin Jakarta import, Security API, `spring.factories`, Hibernate, Docker loader class, compiler `-parameters`, Jackson, Spring Batch, Undertow, `spring-boot-maven-plugin` veya Config Server ile ilgili bulgular ilgili checklist item’ına yönlenir.
- Bazı konular statik koddan kesin kanıtlanamayacağı için detector “initial findings: 0” ile yine applicable ve “manuel smoke/runtime kanıtı gerekli” açıklaması verebilir. Bu “sorun yok, gate otomatik geçti” anlamına gelmez; F5.5 status ve insan evidence süreci devam eder.
 
**`packages/core/src/registry/gates.ts`**
 
- Gate sonucunu hesaplamaz; gate’in plan içinde uygulanabilir olup olmadığını belirler.
- Çoğu kriter always-on’dur. Özel koşullar: enterprise source pin yoksa G1.1’i N/A yapma; enterprise parent kaynağında Boot kontrolünü G3.2’den G4.3’e bırakma; corporate parent/library pin yoksa G4.2’yi N/A yapma; lokal startup yoksa G6.3’ü N/A yapma.
 
### 2.7 Gerçek adım yürütücüleri
 
**`packages/core/src/steps/index.ts`**
 
- `steps/f0.ts ... f8.ts` içindeki executor’ları `ALL_EXECUTORS` listesinde toplar.
- `defaultRegistry()` bu ID’leri map’e çevirip `gates/index.ts` evaluator map’iyle Engine’e verir. Plan registry’si ile gerçek executor registry’si farklı ise parity check durdurmalıdır.
 
**`packages/core/src/steps/common.ts` — executor ortak yardımcıları**
 
- Step’in compile edilmiş `args` değerini alır; bound `inputs`, `plan` veya `jump` yoksa açık `SbuError` üretir.
- `awaitApproval`/`awaitApprovals` approval store’a istek gönderir; pending veya rejected sonucu `Blocked` yapar, gerekli alanları approval olmadan geçirmez.
- Reactor POM’larını modül ilişkisine göre sıralar, effective POM dosyalarını okur, POM değişikliklerini yazar ve Maven Surefire/Failsafe XML sonuçlarından test kimliklerini toplar.
- `runLifecycle` izinli `mvn-lifecycle` command’ini çalıştırır, Maven logunu parse eder, verify ise test case raporlarını okur ve `LifecycleData` döndürür. Hata/timeout ayrımı executor/gate katmanlarında yapılır.
- `buildTestsEvidence` test status map’i, failure/error mesajı, stack, rerun sayısı ve totals’ı kanıta dönüştürür.
 
**`packages/core/src/steps/lifecycle-steps.ts`**
 
- `verifyExecutor` F1.6/F2.7/F6.1 gibi ortak verify step’lerini üretir.
- Maven timeout veya proses başlatılamaması step’i `Failed` yapar. Maven’in normal non-zero build/test sonucu ise ölçüm olarak kaydedilip `Passed` executor sonucu dönebilir; asıl kararı gate evaluator vermelidir. Bu ayrım G1.2/G2.2/G6.1 evaluator farklarının neden önemli olduğunu açıklar.
- F2 gibi çağrılarda before/finish hook ile ölçüm öncesi flag bilgisi veya sonrasında ek doğrulama alınabilir.
 
**`packages/core/src/steps/f0.ts ... f8.ts` — gerçek işlemler**
 
Registry’deki her F dosyasının karşılığı aynı isimli `steps/fX.ts` executor dosyasıdır. Önceki §6 tablolarındaki her satır bu dosyalardaki executor’ın davranışını anlatır. Dosya düzeyindeki temel akış:
 
| Executor dosyası | İçindeki gerçek işlerin grubu |
|---|---|
| `steps/f0.ts` | F0.1 env fingerprint; F0.2 etkin POM ve input çözümü + input approval; F0.3 baseline dependency tree; F0.4 repository inventory; F0.5 build/test baseline; F0.6 startup/health/log; F0.7 PRECHECKS slot/onay; F0.8 plan derleme, recipe `rewrite:discover`, Boot/Cloud/corporate pin resolution ve plan approval/lock. |
| `steps/f1.ts` | Boot veya enterprise parent source pin’ini düzenleme; deprecation raporu; geçici runtime properties migrator ekleme; runtime property raporu veya hedef Boot metadata inceleme; dependency analyze; ortak verify executor. |
| `steps/f2.ts` | Compiler release ve minimum POM version’ları; opsiyonel Java OpenRewrite recipe; JDK risk scan; bounded compile-fix slotu; JDK/CI approval; hedef JDK ile verify. |
| `steps/f3.ts` | OpenRewrite dry-run, patch path/line/dependency analizi, reviewed patch approval, aynı recipe ile gerçek run ve dry-run ölçümü, Boot/Cloud pin normalization, test-compile ölçümü ve residual scan. |
| `steps/f4.ts` | Cloud BOM, knowledge’dan enterprise pins, managed dependency version normalizasyonu, policy coordinate swaps, koşullu Sleuth/tracing değişimi, dependency tree ve D1–D6 sonuçları. |
| `steps/f5.ts` | Deterministik property/codemod rename; test-compile/cluster ölçümü; bounded model compile-fix; kalan cluster için manuel onay ve tekrar ölçüm; checklist status/approval. |
| `steps/f6.ts` | Verify/test sonuçları; deterministic failure classification; yalnız unclassified triage için report-only model önerisi; bounded test-fix; test identity diff; app startup; normalized log diff; migrator raporu ve removal; smoke suite; dependency diff; opsiyonel PERF. |
| `steps/f7.ts` | Infra dosya bulguları ve riskleri; Config Server varsa harici rename/owner; observability; ortam sırası, smoke/deploy ve rollback evidence. Dış ortama deploy yapmaz. |
| `steps/f8.ts` | Schema-valid report; grounded model narrative veya template fallback; açık manuel öğeler için follow-up ticket referans approval’ı; DOCS görev onayları; hash’li review ve build reverify; completion checks ve PR description. |
 
F0.8’te recipe discover başarısızsa veya configured pin çözülmezse plan approval’a geçilmez. F8.3/F8.4 gibi “iş kaydı” adımları ticket açmaz; referansı insandan alıp kanıtlar. Bu executor dosyalarının her biri engine’in `StepContext` nesnesini kullanarak komut, evidence ve approval olaylarını kaydeder.
 
### 2.8 Engine: faz sırası, adım, commit, gate ve yeniden başlatma
 
**`packages/core/src/engine/paths.ts`**
 
- `.spring-upgrade` runtime kökünü ve `policy.lock.json`, `knowledge.lock.json`, `inputs.json`, `user-inputs.json`, `upgrade-plan.lock.json`, `state.json`, `approvals.json`, report/todo/actions/PR/evidence/LLM klasör yollarını tek yerde tanımlar.
- `phaseKey` `J0/F0`, `J1/F1` biçimini; `phaseSequence` ise `[J0/F0, J1/F1…F7, ..., J0/F8]` sırasını kurar.
- `LOCK_FILES` hangi kilit dosyalarının başlangıçta commit edileceğini belirler. Bu path sabitleri kullanıcı arayüzünde yeni dosya isimleri uydurmamak için önemlidir.
 
**`packages/core/src/engine/engine.ts` — `Engine`**
 
- `Engine.open` state/approval/evidence store’larını açar, registry parity’sini doğrular, varsa plan lock’ı parse edip hash’ini kontrol eder.
- `run()` aynı Engine üzerinde eşzamanlı ikinci mutating run’ı reddeder, verilen `AbortSignal`’ı kendi controller’ına bağlar ve `runLoop` çağırır.
- `runLoop` önce planın engine/runbook/policy/knowledge hash güncelliğini, sonra Git context’i denetler. `until` phase/next-step/end biçimine göre durur; tamamlanan fazı tekrar koşmaz.
- `gitContext` gerçek Git repo, branch ve dirty tree koşulunu denetler. Önceden work branch kaydedilmişse dal değişikliği gerekiyorsa ve tree temizse doğru branch’e döner; dirty tree varken otomatik dal değişimi yapmaz.
- `startFresh` F0 dışındaki fazlarda environment drift’i denetler; her faz öncesi temiz tree ister; ilk sıçramada F0 lock/kanıt commit’i ve work branch açılışı yapar; faz başlangıcı için POM/JVM flag snapshot alır.
- `runSteps` plan sırasındaki her step’in applicability/status’unu kontrol eder; geçmişte `Passed` olanı atlar, N/A’yı kaydeder, blocker/failure/cancel’de akışı durdurur.
- `executeStep` step state’i `Running` yapar, eski step kanıtını temizler, `StepContext`/EvidenceStore oluşturur, executor’ı çağırır. Hataları domain error türüne göre blocker/failure/cancel yapar; başarılı step için beklenen dosyaları ve read-only tree temizliğini doğrular; mutating step’i kanıt hash’iyle commit eder; result, command ve timing’i state/evidence’a yazar.
- `finishPhase` gate facts oluşturup her uygulanabilir evaluator’ı çalıştırır ve `facts-N.json`/`gate-N.json` yazar. Başarıda phase evidence commit edip raporu yeniler. F0 gate failure baseline STOP’tur; mutating fazda ilk gate failure `Fixing/Blocked` olup manuel düzeltme ister; ikinci failure attempted changes/evidence’ı saklayıp work branch’i faz start SHA’ya geri alır.
- `resumeExisting` interrupt/dirty tree durumunu araştırır; mutating yarım kalmış değişikliği otomatik başarılı saymaz. `Fixing` sonrası remeasure gereken step’leri arşivleyip yeniden koşturur.
- `envDrift` F0.1 env fingerprint’ini tekrar ölçer; değişmiş JDK/Maven/OS/settings durumunda devamı bloklar.
- `restartPhase` yalnız Failed fazı, zorunlu reason ile açar; evidence arşivlenir, F0 restart’ı plan/lock dosyalarını temizler.
- `recover` yalnız work branch’teki uncommitted changeset’i reset eder; baseline read-only olduğu için F0 recovery’ye izin vermez. CLI confirmation olmadan destructive recovery başlatılmamalıdır.
 
### 2.9 Gate evaluator’ları ve bunların test dosyaları
 
**`packages/core/src/gates/index.ts`**
 
- `gates/g0.ts ... g8.ts` tablolarını bir araya getirip gate ID → evaluator map’i üretir.
- `buildGateFacts`/`stepData` gibi ortak kaynakları dışa verir; evaluator’a çalışma ağacını değiştirme veya kullanıcı girdisi sorma yetkisi vermez.
 
**`packages/core/src/gates/facts.ts` — gate’in ölçtüğü tutarlı veri modeli**
 
- `buildGateFacts`, o fazın planındaki her step için result dosyalarını status/data/artifact listesine dönüştürür; henüz sonucu olmayan uygulanabilir step `Pending`, planın N/A step’i `NotApplicable` olur.
- Gate’e plan ve jump’tan gelen `ExpectFacts` (pin, Java, banned dependencies, allowed flags, environment ceiling, startup/LLM koşulları), F0.5 baseline build/test, canlı çalışma ağacı/commit/POM snapshot/plan lock/slot durumunu verir.
- Evaluator’lar CLI prompt’una veya model yanıtına değil bu `GateFacts` nesnesine bakar. `stepData` yalnız Passed step’in object data’sını verir; eksik veya başarısız step evaluator’ın pass etmesini engellemelidir.
 
**`packages/core/src/gates/util.ts`**
 
- `verdict` problemler yoksa pass, varsa fail; `stepProblem` beklenen step’in varlığını ve `Passed` olduğunu arar; `withStep` step datası yoksa gate’i fail eder.
- `buildProblem`/`testProblem` başlangıç gate’lerinde strict build/test ölçümü yapar.
- `verifyVerdict` F1.2/F2.2 gibi sonraki verify gate’lerinde kullanılır. İncelenen sürümde yalnız timeout’u fail listesine ekler; non-zero exit, test error/failure ve `totals=true` olmasına rağmen minimum test sayısını fail’e dönüştürmez. Runbook/test uyuşmazlığı §9’da açıklanır.
 
**`packages/core/src/gates/g0.ts ... g8.ts`**
 
- Her dosya tek fazın ölçümünü okur: G0 input/build/environment/plan lock; G1 source pin, verify, reports ve migrator; G2 Boot ref/JDK/flags; G3 rewrite/pin/evidence/commit; G4 dependency/corporate pins; G5 compile/checklist/model provenance; G6 tests/startup/migrator/smoke/perf/dependency diff; G7 environment/rollback/infrastructure; G8 report/follow-up/docs/review/completion.
- G3.1, G4.1 ve G6.1 ile verify helper’ının gerçek davranış farkları §9’da tek tek kayıtlıdır.
 
**`packages/core/test/gates/g0-g2.test.ts`, `g3-g4.test.ts`, `g5-g6.test.ts`, `g7-g8.test.ts`, `registry-parity.test.ts`**
 
- Testler genellikle `GateFacts` ve step result’larını fixture olarak kurup evaluator’ın beklenen criterion status ve rationale’ını kontrol eder; gerçek Maven/Artifactory/uygulama deploy’u çalıştıran test değildir.
- `g0-g2.test.ts` G0 input/baseline/plan, G1 source pin/verify/migrator, G2 Boot ref/JDK verify/open flags beklentilerini test eder.
- `g3-g4.test.ts` patch dry-run equality, Boot pin, residual evidence, commits, dependency rule ihlali ve corporate pin beklentilerini test eder.
- `g5-g6.test.ts` compile/manual/model evidence ve test/startup/migrator/smoke/performance/dependency diff gate’lerini test eder.
- `g7-g8.test.ts` deploy environment/rollback evidence, infra risks, docs/follow-ups/review/completion koşullarını test eder.
- `registry-parity.test.ts` runbook’un 61 step/37 gate ID’sinin registry ve executor ile aynı olduğunu, duplicate ID olmadığını, evaluator’ların deterministik olup facts mutate etmediğini sınar.
- Bu test adları kontrat beklentisini gösterir; test dosyasının varlığı, testin gerçekten çalıştırıldığını veya mevcut evaluator ile geçtiğini kanıtlamaz.
 
**`packages/cli/test/cli.test.ts` — mevcut CLI test kalıbı**
 
- `CliIo` stdout/stderr dizilerine yazan ve interaktif olmayan sahte adapter ile kurulur; repo fixture’ı geçici dizine yazılır.
- `main(argv, io, deps)` testinde init/targets/target/inputs/todo akışı, target eligibility/persist edilen JSON, F0 plan approval blocker’ı, approve ve run/resume, status, report/PR file, cost ve hatalı prefix araması test edilir.
- `CliDeps.compose` sahte core servis sağlayabilir. Yeni wizard testleri de prompt/compose boundary’si enjekte ederek bu kalıba uymalı; gerçek servis token’ı veya canlı terminal gerektirmemelidir.
 
### 2.10 VS Code adapter’ı ve kullanıcı belgeleri
 
**`packages/vscode/src/extension.ts` — VS Code aktivasyonu**
 
- Açık file-based workspace’leri tarar; Maven root/policy varlığına göre repo seçer. Root `pom.xml` olmayan bir klasörü nested fixture POM’ları yüzünden yanlış proje saymaz.
- Policy ayarı yoksa `.spring-upgrade/policy/policy.yaml` managed policy yolunu seçer; mevcut policy’yi oraya kopyalayabilir veya gömülü örnek oluşturabilir. Bu VS Code bootstrap davranışıdır; CLI wizard bunu sessiz policy mutation’ı olarak kopyalamamalıdır.
- `Secrets`, `Controller`, VS Code language model provider, dashboard, views, status bar, chat, model tools ve komutları register eder.
- Policy/LLM settings, POM ve `.spring-upgrade` state/approval/report/knowledge dosyaları için watcher kurar; değişiklik olduğunda controller refresh/recompose edilir.
- Deactivate sırasında subscriptions dispose edilir; Controller aktif engine run’ını cancel eder.
 
**`packages/vscode/README.md` — extension kullanıcı davranışı**
 
- Trusted Maven workspace, policy/knowledge hazırlığı, target seçimi, plan approval ve run/resume/next/cancel akışını tarif eder.
- Görünümler, `@springup` salt-okunur chat komutları, `sbu.*` ayarları, SecretStorage üzerinden token, model tier seçimi ve knowledge import/sync/approval sürecini açıklar.
- Mock smoke test’in gerçek extension host/Marketplace/deployment kanıtı olmadığını, bir repo üzerinde tek mutating session kullanılmasını ve gerçek Maven/CI/environment doğrulamasının ayrıca gerektiğini belirtir.
- Bu dosya VS Code ürün deneyiminin kaynağıdır; aynı ayar ekranlarını terminale taşımak için birebir kod spec’i değildir.
 
### 2.12 Hedef/credential/report yardımcılarının ek kaynakları
 
| Kaynak yolu | İşlev ve bu analizdeki yeri |
|---|---|
| `packages/core/src/targets/index.ts` | `detectCurrentBoot` tüm repo POM’larını okuyup parent/BOM version’larını toplar; tek version varsa minor/source döndürür, modüller karışıksa veya enterprise parent’ın version’ı etkin POM olmadan bilinmiyorsa tahmin etmek yerine unresolved döner. `targetOptions` policy `stops`, `allowedTargets`, exact pins, current minor, Java/Cloud ve catalog availability ile selectable/reason/recommended/jumps hesaplar. `selectTarget` yalnız selectable policy minor’u kabul eder ve mevcut user-input schema’ya yazar. |
| `packages/core/src/pom/boot.ts`, `pom/effective.ts`, `pom/pom-file.ts` | Boot version kaynağını starter parent, BOM import veya enterprise parent olarak tanır; statik POM ile etkin POM çözümlemesini ayırır. Enterprise parent’ın Boot sürümü doğrudan parent coordinate’inden uydurulmaz; `help:effective-pom`/IN-04 gerekir. `PomFile` parse ve güvenli edit operasyonları POM kaynak türünü koruyarak değişiklik yapar. |
| `packages/core/src/knowledge/slots.ts`, `knowledge/session.ts`, `knowledge/view.ts` | CONF slotlarının requirement/schema türünü tanımlar; knowledge source hash/stale/conflict, approvals, lock ve phase/jump’a uygun binding’i yönetir. Slotun “configured”, “synced”, “bound” ve “approved/locked” durumları birbirinin yerine geçmez. |
| `packages/core/src/artifactory/catalog.ts` | Repository’ye göre cache’li BOM version catalogue, patch listesi ve artifact existence result’ı sağlar. `latest`/metadata bilgisi kullanıcıya gösterilebilir; upgrade pin’ini yalnız policy seçer. |
| `packages/core/src/confluence/sync.ts`, `confluence/config.ts` | CQL/scope, URL, auth ve token’ı doğrular; cache freshness ve page sync’ini yönetir. Confluence sayfası içeriği raw alınsa bile knowledge proposal/approval/lock olmadan kurumsal pin kararı olarak kabul edilmez. |
| `packages/core/src/llm/models.ts`, `llm/factory.ts`, `llm/slot-runner.ts` | `ModelSelection` small/default model değerini `allowedModels` glob’larına göre doğrular; factory provider/settings/key’i policy ile kurar; slot runner prompt/JSON schema/semantic check, redaction, record/replay ve call/token budget uygular. `summarizeCost` yalnız mevcut model fiyatı ile maliyet hesaplar. |
| `packages/core/src/report/reporter.ts`, `report/build.ts`, `report/schema.ts` | Evidence/state/plan kaynaklarından aynı `UpgradeReport` modelini kurar; JSON/Markdown/todo/actions/PR metnini üretir ve schema doğrular. Invalid report ise dosyaları yazmaz; `FileReporter` engine içinden hata verir. |
 
### 2.11 Temel dosyalar için hızlı sözlük
 
| Kaynak yolu (incelenen uygulamadaki konumu) | Neden incelendi ve bu belgede neyi açıklar? |
|---|---|
| `README.md`; `docs/runbook/spring-boot-upgrade-runbook.v2.1.md` | Ürün kapsamı/kurulum ve 61 step/37 gate yürütme kontratı. |
| `packages/cli/src/bin/sbu.ts`, `main.ts`, `runtime.ts`, `args.ts`, `io.ts` | CLI prosesinin başlaması, komut dispatch’i, ortak option/context, test seam’i ve terminal sınırı. |
| `packages/cli/src/commands/setup.ts`, `knowledge.ts`, `run.ts`, `info.ts` | Bugünkü target/input, sync/approval, engine run/resume, report/model/cost işlemleri. |
| `packages/core/src/node/compose.ts` | Policy/config, Node servisleri, credential, provider, runbook ve core runtime composition. |
| `packages/core/src/planner/jumps.ts`, `compile.ts`, `needed.ts` | Hedef zinciri hesabı, validation, applicability, zorunlu policy/JDK alanları ve hash’li plan. |
| `packages/core/src/registry/index.ts`, `registry/steps/`, `registry/gates.ts`, `registry/facts.ts` | Runbook ID parity’si, tool/arg planning’i ve koşullu step/gate’ler. |
| `packages/core/src/steps/index.ts`, `steps/f0.ts ... f8.ts`, `steps/common.ts`, `steps/lifecycle-steps.ts` | Gerçek Maven/POM/model/approval işlemleri ve ortak evidence/test helper’ları; §6’daki her satır bunlara karşılık gelir. |
| `packages/core/src/engine/paths.ts`, `engine/engine.ts` | `.spring-upgrade` artefact adları, faz sırası, clean-tree/env lock, adım/gate çalışması, commit/retry/rollback/restart/recover. |
| `packages/core/src/gates/index.ts`, `gates/util.ts`, `gates/g0.ts ... g8.ts` | Gate fact’leri ve evaluator sonuçlarının nasıl hesaplandığı; §9’daki bilinen semantik farkları. |
| `packages/core/test/gates/*.test.ts` | Gate’lerin fixture tabanlı sözleşme beklentileri; gerçek servis entegrasyonu/deployment testi değildir. |
| `packages/vscode/src/extension.ts`, `packages/vscode/README.md` | VS Code host’unun core’u nasıl bağladığı ve mevcut VS Code kullanıcı/credential deneyimi. |
 
Runbook başlığına göre sözleşme 61 adım, 37 gate kriteri, 14 operasyon kuralı, 6 dependency kuralı, 13 giriş ve 38 migration checklist öğesinden oluşur. Bilgi modeli 11 CONF slotu tanımlar.
 
## 3. Mimari ve sorumluluk sınırları
 
### 3.1 Core
 
Core’un temel akışı şöyledir:
 
1. `composeServices` proje kökünü, policy’yi, runbook’u ve knowledge lock’u yükler; Maven/Git/HTTP/host/LLM servislerini oluşturur.
2. F0.2 proje ve etkin POM’lardan girişleri çözer; eksik veya çelişkili bilgiyi sessizce tahmin etmek yerine kanıt ve blocker üretir.
3. F0.4 envanterinden proje gerçekleri çıkarılır. F0.8, policy ve onaylı knowledge ile `J1 ... Jn` planını derler.
4. Plan; runbook, policy, knowledge, input ve envanter hash’lerini, adımları, araç argümanlarını, atlanma nedenlerini, gate’leri ve checklist’i taşır.
5. Engine her fazı sırayla açar; adım sonuçlarını kaydeder, faz gate’lerini değerlendirir ve başarılı faz kanıtını commit eder.
6. Raporlama, aynı kanıtlardan JSON/Markdown raporu, todo, developer actions ve PR açıklaması üretir.
 
Runbook ve registry eşleşmesi `assertRegistry` ile doğrulanır. Runbook adımları, gate’leri veya checklist’i ile kayıtlı uygulama uyuşmazsa uygulama registry mismatch ile durur.
 
### 3.2 Arayüzler
 
**CLI (`sbu`)** aşağıdaki komutları sağlar:
 
`init`, `targets`, `target`, `inputs`, `knowledge`, `run`, `status`, `todo`, `actions`, `guide`, `approvals`, `approve`, `explain`, `report`, `versions`, `models`, `cost`, `restart`, `recover`, `verify-registry`; ayrıca `help` ve `version`.
 
- `init` policy örneğini yalnızca yoksa üretir; örnek policy placeholder içeriyorsa çalıştırılabilir policy yerine geçmez.
- `targets` policy hedeflerini, pinleri, Java/Cloud değerlerini ve mevcut katalog durumunu listeler. `target` yalnızca policy’nin seçilebilir hedefini kullanıcı girdisi olarak kaydeder.
- `inputs` change request, base branch ve yerel başlatma gibi kullanıcı alanlarını günceller.
- `knowledge` Confluence senkronizasyonu, cache, proposal, onay, lock ve skill durumunu yönetir.
- `run`, devam edilebilir fazı çalıştırır; `--next` tek adımda durur, `--until` bir fazda durur, `--no-sync` knowledge senkronizasyonunu kapatır.
- `approvals`/`approve` insan kararlarını listeler/kaydeder; gerekli veri alanları sağlanmadan approval tamamlanmaz.
- `status`, `todo`, `actions`, `guide`, `explain`, `report`, `versions`, `models`, `cost` kanıt ve çalışma durumunu sunar.
- `restart` başarısız fazı gerekçeyle yeniden açar. `recover` work branch üzerindeki tamamlanmamış değişiklikleri geri alır ve onay ister.
 
Global CLI seçeneklerinde repo, policy/runbook, model ayarı ve Artifactory token’ı vardır. Confluence/Artifactory/LLM erişim anahtarları desteklenen ortam değişkenlerinden alınır; ayar dosyasına veya kanıta yazılmamalıdır.
 
**VS Code extension** aynı core’u güvenilir yerel Maven workspace üzerinde kullanır. Dashboard hedefi ve model modunu gösterir; `Run/resume`, `Run next step`, `Pause/cancel`, policy açma, rapor/todo, approvals ve actions gibi komutlar vardır. Activity Bar’da dashboard, work list, developer actions, approvals ve skills görünümleri bulunur. `@springup` sohbeti status/todo/actions/why-blocked/explain/guide/cost/versions sunar ve belgelenmiş sözleşmesine göre **salt okunurdur**; kullanıcı adına faz çalıştırmaz veya approval vermez. VS Code modelleri, SecretStorage, Confluence ve Artifactory ayarları bu host’a özeldir.
 
### 3.3 Policy, runbook, knowledge ve model
 
- **Policy** hedef zinciri, exact Boot/Cloud/tool pinleri, Java/JDK yolları, recipe adları, minimum dependency sürümleri, coordinate swap’ler, yasak dependency’ler, build/startup parametreleri, deployment sınırı ve LLM budget/allowlist’ini belirler. Model policy yerine geçemez.
- **Runbook** faz sırasını, 61 adımı, 37 kriteri ve checklist’i tanımlar. Açık runbook override’ı veya geçerli Confluence runbook’u kullanılabilir; aksi durumda embedded runbook’a düşülür. Registry eşleşmesi zorunludur.
- **Knowledge** yerel Markdown veya read-only Confluence içeriğinden gelir. Kaynak hash’leri, satır aralıkları ve türlenmiş içerik korunur. Çakışan veya kaynak değişikliği nedeniyle stale olan öğeler planı durdurabilir. Model önerileri kaynak alıntısı, şema/semantik doğrulama ve insan onayı olmadan onaylı knowledge olmaz.
- **CONF slotları** precheck, library pin, deployment, smoke, docs gibi kurumsal/operasyonel kararları taşır. Gerekli slot eksikse plan derlemesi/ilgili adım bloklanabilir.
- **LLM** yalnızca tanımlı slotlarda, politika moduna göre bounded/suggest/off davranır. İstek hash’iyle kayıt/replay, schema ve semantik doğrulama, secret redaction, çağrı/token budget ve allowlist uygulanır. Model sürüm, phase sırası, dependency kararı veya gate sonucunu belirlemez; komut çalıştırmaz ve build dosyasını serbestçe düzenleyemez.
 
## 4. Genel yürütme akışı
 
| Sıra | Kapsam | İş |
|---|---|---|
| 1 | Proje hazırlığı | Maven repo, Git branch, policy, `user-inputs.json`, gerekli knowledge ve token/servis ayarları hazırlanır. |
| 2 | `J0/F0` — bir kere | Ortam ve proje başlangıç kanıtı alınır; girdiler onaylanır; baseline, dependency tree ve envanter oluşturulur; plan ve recipe/pin doğrulaması yapılır; plan için insan onayı alınır. Baseline bu aşamada read-only olmalıdır. |
| 3 | `J1/F1 ... F7` | İlk policy sıçraması sırayla yürütülür. JDK değişikliği varsa F2 uygulanır; fazlar atlanmaz, uygulanamaz olan açıkça kaydedilir. |
| 4 | `J2 ... Jn`, her biri F1–F7 | Her sonraki policy stop için aynı faz akışı tekrarlanır. Aradaki stoplar atlanamaz. |
| 5 | `J0/F8` — bir kere | Nihai rapor, takip işleri, docs, review ve completion kontrolü yapılır. |
| 6 | İnsan kapanışı | Gerekli developer actions/approval’lar çözülür; push, PR açma, dış CI ve gerçek ortam deploy onayı geliştiricide kalır. |
 
`stopsBetween` mevcut minor ile hedef arasındaki policy stop’larını üretir. Hedef stop değilse, izinli target değilse, pin/recipe/Cloud uyumu/Java/JDK veya diğer zorunlu policy alanları eksikse F0.8 plan derlemesi blocker üretebilir. Aynı minor’a hedef veya downgrade kabul edilmez.
 
Engine, plan hash’inin güncelliğini, Git repo/branch durumunu ve F0.1’de kaydedilen environment hash’ini kontrol eder. F0 sonrasında faz başlangıcında temiz çalışma ağacı ve environment lock beklenir. İlk J1 öncesinde work branch açılır ve lock/baseline artefact’ları kaydedilir. Mutating adımlar ayrı commit disipliniyle; faz kanıtı faz kapanışında commit edilir.
 
Bir adımın `Passed` olması beklenen kanıt dosyalarının varlığı ve read-only adımlar için çalışma ağacının değişmemesiyle de doğrulanır. Faz tamamlanınca gate facts üretilir ve 37 tanımlı kriterden o plana uygulanabilir olanlar çalışır. İlk başarısız gate’te faz `Fixing` durumunda durur; düzeltmeden sonra devam eder. İkinci başarısız denemede faz `Failed` olur, değişiklikler başarısız branch’te korunur ve work branch faz başlangıcına geri alınır. `restart` başarısız fazı gerekçeyle yeniden başlatır. İptal edilen veya mutating adımda yarım kalan iş otomatik olarak başarılı sayılmaz; recover/manuel inceleme gerekebilir.
 
Exit durumları CLI’da tamamlandı/beklemede `0`, blocker `2`, STOP/failed `3`, cancel `130` olarak döner.
 
## 5. Girdiler (IN-01 … IN-13)
 
| ID | Alan | Nasıl belirlenir / neden gerekir |
|---|---|---|
| IN-01 | Repo ve base branch | Kullanıcı/aktif Git branch’inden alınır; planlanan upgrade work branch adı da buradan üretilir. |
| IN-02 | Build tool | Maven algılanır; Gradle tespit edilirse destek dışı blocker olur. Maven wrapper kullanılabilir. |
| IN-03 | Boot version kaynağı | Parent, BOM import veya enterprise parent; etkin POM ve POM referanslarından tespit edilir. |
| IN-04 | Mevcut Boot sürümü | Etkin POM önceliklidir; tüm reactor modülleri aynı final sürümde olmalı. Enterprise parent’ta etkin POM gerekir; karışık sürüm çatışmadır. |
| IN-05 | Hedef Boot minor | Yalnız policy `allowedTargets` ve `stops` içindeki hedef. Kullanıcı serbest sürüm yazamaz; exact patch policy pininden gelir. |
| IN-06 | Mevcut/hedef Java | Compiler release/source/target ve policy Java gereksiniminden türetilir; modüller uyuşmalı ve gerekli JDK home tanımlı olmalı. |
| IN-07 | Mevcut/hedef Spring Cloud | POM/BOM’dan tespit edilir, hedef train policy’den gelir; Boot/Cloud uyumu kontrol edilir. |
| IN-08 | Enterprise parent ve library pinleri | `ENT_LIB_PINS` onaylı knowledge lock’tan; parent ve ortak library’ler için minor’a özgüdür. |
| IN-09 | Change request | Kullanıcı girdisi veya `CHANGE_REQUEST` slotu ve policy pattern’i; policy gerektiriyorsa boş bırakılamaz. |
| IN-10 | Tool sürümleri | Maven/OpenRewrite plugin ve recipe sürümleri policy’den exact alınır; çözülmüş input policy ile aynı olmalı. |
| IN-11 | Yerel başlatma | Kullanıcı “mümkün” + Spring profili/modül ya da “mümkün değil” beyan eder; mümkün değilse startup için MAN kanıtı gerekir. |
| IN-12 | Ara deployment ortam tavanı | Policy ve `ENV_ORDER`; final olmayan sıçramada hangi ortama kadar gidilebileceğini sınırlar. |
| IN-13 | LLM modu | Policy’deki off/suggest/bounded; çözülmüş input ile policy uyuşmalıdır. Model/slot ayarlarını tek başına açmaz. |
 
## 6. Fazlar ve 61 adım
 
Adım ID’si, kayıtlı tool/argüman üreticisi ve aşağıdaki anlatım birlikte okunmalıdır. “Kanıt” tek başına tüm dosyalar demek değildir; her executor’ın `result.json`, komut kayıtları ve kendi özel artefact’ları da engine tarafından tutulabilir.
 
### Faz 0 — Baseline ve plan (bir kere, J0)
 
Başlangıçta read-only analiz yapılır. F0 gate’leri geçmeden ilk upgrade work branch/fazı başlamaz.
 
| Adım | Kayıtlı tool | İşleyiş, koşul ve çıktı |
|---|---|---|
| F0.1 | `env` | Policy’de gerekli JDK release’leri için Java/Maven/OS/ayar ortamını ölçer; `settings.xml` parmak izi dâhil env hash üretip `env.json` yazar. Hiç yapılandırılmış JDK yoksa blocker. |
| F0.2 | `inputs` | Reactor POM’ları yükler; her modülde `help:effective-pom` çalıştırır; Maven/wrapper, Boot kaynağı/sürümü, Java, Cloud, branch ve kullanıcı girdilerini birleştirir. Eksik/çelişkili alanları `inputs.json` ve `.spring-upgrade/inputs.json` içine yazar, kullanıcı onayı ister. |
| F0.3 | `mvn:dep-tree` | Her modül için başlangıç JSON dependency tree’sini alır; unresolved tree veya Maven başarısızlığı adımı başarısız kılar. `deps-before.json`. |
| F0.4 | `scan:inventory` | Kaynak, test, build config, POM, Spring property, teknoloji ve altyapı dosyalarını deterministik tarar; sıralı bulgular/teknoloji/modül özetini `inventory.json` yapar. |
| F0.5 | `mvn:lifecycle` | Mevcut Java ile baseline `clean verify` çalıştırır; Maven çıktısı, test kimlikleri ve sonuçlarını `build-baseline.json`, `tests-baseline.json` üretir. |
| F0.6 | `app` | IN-11 uygunsa baseline uygulamayı başlatır, health endpoint’ini bekler, logu toplar ve normalize WARN/ERROR imzaları çıkarır. IN-11 “no” ise `NotApplicable`; “yes” beyanıyla health başarısızlığı gate’i durdurur. |
| F0.7 | `conf:PRECHECKS` | Onaylı PRECHECKS knowledge slotundaki zorunlu önkoşulları/approval maddelerini bağlar ve evidence üretir; onay/slot eksikliği blocker olabilir. |
| F0.8 | `plan` | F0.2 girdileri ve F0.4 envanteriyle ara sıçramaları, faz/step applicability, gate’ler ve checklist’i derler; OpenRewrite recipe discover ve exact Boot/Cloud/corporate artifact pin doğrulaması yapar. Uygun değilse planı bloklar; uygunsa kullanıcıdan **plan onayı** alır, hash’li lock’ları ve `upgrade-plan.lock.json` yazar. |
 
**F0 gate’leri**
 
| Gate | Kriter |
|---|---|
| G0.1 | F0.2 başarıyla çözülmüş; tüm zorunlu IN-01…IN-13 eksiksiz ve çelişkisiz; F0’da gereken CONF slotları bound; PRECHECKS adımı geçerli. |
| G0.2 | Baseline `clean verify` çıkış kodu 0/SUCCESS. |
| G0.3 | Baseline test failure + error toplamı 0; kırık baseline testine waiver yok. |
| G0.4 | Çalışma ağacı temiz ve F0.1 `env.json` mevcut. |
| G0.5 | Plan lock mevcut/hash’i geçerli ve insan plan onayı kaydedilmiş. |
 
### Faz 1 — Kaynak sürüm hazırlığı (her sıçrama)
 
| Adım | Kayıtlı tool | İşleyiş, koşul ve çıktı |
|---|---|---|
| F1.1 | `pom-edit:boot-version` | Kaynak minor’u policy’deki exact patch’e taşır; parent/BOM/enterprise-parent kaynak türünü korur. Sürüm zaten pinliyse veya enterprise parent pin’i yoksa açıkça atlanır. |
| F1.2 | `mvn:lifecycle` | Kaynak Java ile compile yapar; deprecation/warning tanılarını etkinleştirip sıralı rapor üretir (`deprecations.json`). |
| F1.3 | `pom-edit:add-migrator` | `spring-boot-properties-migrator` dependency’sini geçici runtime scope’ta ekler; versiyonu BOM yönetir. |
| F1.4 | `properties-report` | Yerel startup mümkünse migrator ile uygulama çalıştırıp property uyarılarını toplar; değilse hedef Boot metadata artifact’larını inceleyerek rapor çıkarır (`properties-report.json`). |
| F1.5 | `mvn:dep-analyze` | Kullanılmayan dependency adaylarını listeler (`unused-candidates.json`). Otomatik silme kararı vermez; runtime/reflection kullanımı nedeniyle removal insan onayı gerektirir. |
| F1.6 | `mvn:lifecycle` | Kaynak Java ile hazırlık sonrası `clean verify` yapar, test toplamlarını kaydeder (`tests-F1.json`). |
 
**F1 gate’leri:** G1.1 Boot kaynak minor’unun exact policy pininde (enterprise durumunda uygun parent pininde) olması; G1.2 clean verify ve baseline test gereksinimi; G1.3 deprecation/property raporlarının, boş olsalar bile, üretilmesi; G1.4 tek yeni dependency’nin runtime kapsamlı geçici migrator olması.
 
### Faz 2 — Java baseline (her sıçrama; Java yükselmiyorsa faz N/A)
 
Faz, `java.after > java.before` olduğunda uygulanır. Herhangi bir atlama gerekçesi plan ve rapora yazılır.
 
| Adım | Kayıtlı tool | İşleyiş, koşul ve çıktı |
|---|---|---|
| F2.1 | `pom-edit:java-release` | Maven `maven.compiler.release` değerini sıçrama için hesaplanan hedef Java’ya taşır. |
| F2.2 | `pom-edit:minimum-versions` | Policy Java minimumlarını yalnız projede gerçekten bulunan coordinate’lere uygular; kullanılmayan koordinatları eklemez. Uygulanabilir pin yoksa N/A. |
| F2.3 | `rewrite` | Yalnız `javaMigration.enabled` ve hedef release için recipe tanımlıysa policy’deki pinned Java migration recipe’sini dry-run/run ve karşılaştırmayla yürütür; aksi N/A. |
| F2.4 | `scan:java-risks` | Kaynak/sınıf yolunda kaldırılmış JDK API’leri, JAXB, internal API, Nashorn ve eski JVM seçenekleri gibi Java yükseltme risklerini tarar (`java-risks.json`). |
| F2.5 | `llm:compile.fix` | LLM açık/erişilebilir ve policy izinliyse compile cluster’ları için sınırlandırılmış patch ister; dosya/çizgi/deneme/token sınırları geçerlidir. LLM kapalıysa manuel işe yönlendirip N/A. |
| F2.6 | `approval:ci-jdk` | JDK’yı belirten Docker/CI/manifest dosyalarını ve gerekli değişiklikleri geliştirici incelemesi/onayına sunar; otomatik dış CI imajı güncellemesi değildir. |
| F2.7 | `mvn:lifecycle` | Hedef Java ile `clean verify` çalıştırır, test sonuçlarını kaydeder (`tests-F2.json`). |
 
**F2 gate’leri:** G2.1 Boot POM referansları faz başındakiyle aynı; G2.2 hedef-JDK doğrulaması ve baseline test sayısı; G2.3 yeni `--add-opens`/`--add-exports` bayraklarının policy allowlist’inde olması ve gerekçeli onay kaydı bulunması.
 
### Faz 3 — OpenRewrite ile otomatik migration (her sıçrama)
 
| Adım | Kayıtlı tool | İşleyiş, koşul ve çıktı |
|---|---|---|
| F3.1 | `rewrite:dryRun` | Policy’deki geçiş recipe’si ve artifact’ları pinned plugin ile çalıştırılır; patch ve datatable’lar üretilir, gerçek POM değişikliği uygulanmaz. |
| F3.2 | `patch-analyze` | Dry-run patch dosya yolları/türleri, değişen satırlar, dependency düzenlemeleri ve konu dışı değişiklikler açısından kontrol edilir; `rewrite-summary.json`. |
| F3.3 | `approval:rewrite-patch` | İnsan, çalıştırılacak `target/rewrite/rewrite.patch` içeriğini gözden geçirip onaylar/reddeder. |
| F3.4 | `rewrite:run` | Aynı pinned plugin/recipe/parametrelerle gerçek migration’ı uygular; dry-run ile karşılaştırma verisi üretir ve otomasyon değişikliğini ayrı commit eder. |
| F3.5 | `pom-edit:pin-versions` | Boot/Cloud POM sürümlerini hedef policy exact pin’ine normalize eder; enterprise-parent kullanılıyorsa parent pin’ini F4.2’ye bırakıp atlanır (`version-pins.json`). |
| F3.6 | `mvn:lifecycle` | `clean test-compile` çalıştırır; bu ara aşamada yeşil build zorunlu değildir, derleme hataları kayıt edilir (`compile-errors-F3.json`). |
| F3.7 | `scan:residual` | Hedef Boot geçişine ait kalan envanter/migration bulgularını yeniden tarar (`residual-F3.json`). |
 
**F3 gate’leri:** G3.1 dry-run ile gerçek run’ın aynı olması; G3.2 target Boot exact pin’i (enterprise parent ise kontrol F4.3’e bırakılır); G3.3 compile error ve residual artefact’larının kaydı; G3.4 temiz çalışma ağacı ve F3.4/F3.5 değişikliklerinin automation commit’lerinin bulunması.
 
### Faz 4 — Platform ve dependency uyumu (her sıçrama)
 
| Adım | Kayıtlı tool | İşleyiş, koşul ve çıktı |
|---|---|---|
| F4.1 | `pom-edit:cloud-bom` | Spring Cloud kullanılıyorsa hedef Boot minor’una uygun policy train/pin’ini ve varsa minimum sürümü uygular. Cloud kullanılmıyorsa veya train tanımsızsa N/A/plan blocker koşulu oluşur. |
| F4.2 | `conf:ENT_LIB_PINS` | Hedef minor için onaylı knowledge lock’tan corporate parent ve shared-library pin’lerini alıp POM’lara uygular; SNAPSHOT istisnası varsa ayrıca policy snapshot kararı gerekir. Uygulanabilir pin/parent yoksa N/A. |
| F4.3 | `pom-edit:managed-versions` | BOM’un yönettiği explicit version override’larını azaltır; policy minimumları ve onaylı library pin’lerini korur; effective dependency/POM verisiyle işlem yapar. |
| F4.4 | `pom-edit:coordinate-swaps` | Geçiş anahtarına göre policy coordinate rename, classifier, add-when-present/remove kurallarını uygular. Bu geçişte kural tanımlı değilse N/A. |
| F4.5 | `pom-edit:tracing` | Yalnız 2.7→3.0 ve Sleuth/Springfox kullanımı varsa onaylı `TRACING_STACK` ile Sleuth çıkarma, Micrometer tracing/exporter ekleme ve ilgili minimumları uygular; slot/bilgi eksikliği tamamlanmamış iş bırakır. |
| F4.6 | `mvn:dep-tree` | Hedef Java ile sıçrama dependency tree’lerini çıkarır ve D1–D6 dependency kurallarının ölçümlerini üretir (`deps-<jump>.json`, `dep-rules.json`). |
 
**F4 gate’leri:** G4.1 D1–D6; G4.2 uygulanabilir corporate parent/library sürümlerinin knowledge lock ile tam eşleşmesi; G4.3 Boot POM hedef pin’i. Enterprise parent veya erişilemeyen dependency’lerde resolved tree’nin ne ölçüde toleranslı olduğu gate implementasyonuna bağlıdır; ayrıca §9’a bakınız.
 
### Faz 5 — Kalan kod migration’ı (codemod → model → manuel)
 
| Adım | Kayıtlı tool | İşleyiş, koşul ve çıktı |
|---|---|---|
| F5.1 | `codemod` | Hedef Boot’a kayıtlı deterministic property/package codemod’larını ve onaylı knowledge rename set’ini uygular; otomasyon değişikliğini ayrı commit eder (`codemods-F5.json`). |
| F5.2 | `mvn:lifecycle` | `clean test-compile` çalıştırıp hataları deterministik gruplar/kök nedenler halinde raporlar (`compile-errors-F5.json`, `clusters-F5.json`). |
| F5.3 | `llm:compile.fix` | LLM açık ve policy izinliyse cluster başına sınırlı compile düzeltme önerir. Patch sadece strict doğrulama (hata azaltma, yeni hata kodu olmaması, değişiklik sınırları ve onay) sonrası kabul edilir. Kapalıysa atlanır. |
| F5.4 | `approval:manual-clusters` | Kalan compile cluster’larını dosya/konum ve ölçümle geliştiriciye verir; manuel düzeltme sonrası compile’ı yeniden ölçer (`manual-clusters-F5.json`). |
| F5.5 | `checklist-status` | Bu Boot geçişine ait 38’lik katalogdan uygulanabilir davranış checklist maddelerinin durum/kanıt/onaylarını kaydeder. |
 
**F5 gate’leri:** G5.1 main ve test compilation başarılı/hata kalmamış; G5.2 blocker checklist maddesi pending değil; G5.3 kabul edilen model patch’lerinin request/response/validation/approval kaydı tamam; G5.4 model ve manuel değişiklikleri otomasyon commit’lerinden ayrı izlenebilir.
 
### Faz 6 — Test ve runtime doğrulama (her sıçrama)
 
| Adım | Kayıtlı tool | İşleyiş, koşul ve çıktı |
|---|---|---|
| F6.1 | `mvn:lifecycle` | `clean verify` çalıştırır; Surefire/Failsafe failure rerun ayarları ile flakiness ölçer; test/build kanıtını yazar (`tests-F6.json`). |
| F6.2 | `classify` | F6.1 failure’larını deterministic signature’lara göre sınıflandırır (`failure-classes.json`). |
| F6.3 | `llm:test.triage` | Yalnız sınıflandırılmamış hata kümeleri için raporlama amaçlı model sınıf/rationale önerisi ister; bu öneriler deterministik sınıflandırmayı/gate kararını değiştirmez. LLM kapalıysa skip/rapor. |
| F6.4 | `llm:test.fix` | İzin varsa API değişikliklerinden etkilenen test altyapısına bounded patch ister; assertion’ı zayıflatma veya test kapsamını düşürme kabul edilmez. |
| F6.5 | `tests-diff` | Baseline ve güncel test kimliklerini karşılaştırır; eksik, eklenen, değişen ve newly-skipped testleri raporlar (`tests-diff.json`); kayıp test için MAN açıklaması gerekir. |
| F6.6 | `app` | Uygun profile/module ve hedef JDK ile uygulamayı başlatır; health UP bekler, log toplar, işlemi kapatır. IN-11 no ise otomatik startup yerine startup-log manuel kanıtı/onayı ister. |
| F6.7 | `log-diff` | Başlangıç ve sıçrama WARN/ERROR imzalarını normalize edip farkını bulur; yeni imzalar onaylı istisna gerektirebilir (`log-diff.json`). |
| F6.8 | `migrator-cleanup` | Migrator diagnostic raporunun boş olduğunu ölçer/kanıt ister; geçici migrator’ı POM’dan kaldırır ve startup mümkünse migrator’sız final startup doğrular (`startup-final.log`). |
| F6.9 | `conf:SMOKE_SUITE` | Onaylı profile/tags/test pattern ile smoke/contract suite çalıştırır (`smoke.json`); gate test sonucu bekler. |
| F6.10 | `mvn:dep-tree` | Son dependency ağacını çıkarır, baseline ile added/removed/changed coordinate farkını üretir (`deps-diff.json`). |
| F6.11 | `conf:PERF` | PERF slotu varsa belirtilen startup/performance/memory eşiklerine göre ölçüm/manuel kanıt toplar (`perf.json`); slot opsiyonel ve unbound ise N/A. |
 
**F6 gate’leri:** G6.1 `clean verify`, failure/error ve rerun durumu; G6.2 test count baseline’dan düşük olmamalı ve missing/newly skipped kimlikler onaylı açıklanmalı; G6.3 startup mümkünse health UP ve yeni log imzaları onaylı; G6.4 migrator raporu boş ve dependency kaldırılmış; G6.5 smoke geçer ve PERF varsa eşikler içinde; G6.6 dependency diff var ve flaky test risk olarak görünür. Kaynak evaluator’ların bu beklentileri ne ölçüde gerçekten uyguladığı §9’da ayrıca belirtilmiştir.
 
### Faz 7 — Platform/deployment (her sıçrama)
 
| Adım | Kayıtlı tool | İşleyiş, koşul ve çıktı |
|---|---|---|
| F7.1 | `infra-findings` | Docker, Helm, Kubernetes, CI ve ilişkili dosyalardaki hedef geçiş bulgularını çıkarıp geliştirici incelemesine sunar (`infra-findings.json`); dış ortamı değiştirmez. |
| F7.2 | `scan:infra-risks` | Loader/package/launch script/jar mode, graceful shutdown, health probe ve container davranışı gibi altyapı risklerini dosya ve kural bazında tarar (`infra-risks.json`). |
| F7.3 | `conf:CONFIG_SERVER` | Config Server kullanılıyorsa onaylı repository/owner bilgisiyle harici config key rename’leri ve sahip aksiyonlarını üretir (`external-renames.json`); kullanılmıyorsa N/A. |
| F7.4 | `observability` | Tracing propagation, metric name/tag, dashboard ve alert etkisini inventory/runtime kanıtıyla inceler; manuel kapanış gerektiren bulguları yazar (`observability.json`). |
| F7.5 | `conf:ENV_ORDER` | Onaylı ortam sırasını, smoke/deploy referanslarını, change window ve rollback kanıtını toplar; ara sıçramada policy tavanını aşmaya izin vermez (`env-evidence.json`). |
 
**F7 gate’leri:** G7.1 izin verilen son ortamda smoke onayı + ticket/evidence link’i; G7.2 onaylı rollback denemesi + kanıt referansı; G7.3 tüm altyapı riskleri done veya gerekçeli N/A.
 
### Faz 8 — Kapanış ve rapor (bir kere, J0)
 
| Adım | Kayıtlı tool | İşleyiş, koşul ve çıktı |
|---|---|---|
| F8.1 | `report` | Kanıtlardan şema doğrulamalı JSON/Markdown rapor, todo, developer actions ve PR açıklaması üretir; rapora baseline, fazlar, riskler ve model kullanımını ekler. |
| F8.2 | `llm:report.narrative` | Rapor kanıtına dayalı özet ister; schema/grounding doğrulaması başarısızsa deterministik template metnine döner. LLM off ise template kullanılır. |
| F8.3 | `followups` | Açık manuel maddeler için takip işi, sahip ve referans bilgisi taslağı üretir; harici ticket açılması insan işidir. |
| F8.4 | `conf:DOCS` | DOCS slotundaki dokümantasyon/bildirim/onay görevlerini bağlar ve tamamlanma kanıtı toplar. |
| F8.5 | `review` | Review package/fingerprint oluşturur, build etkileyen son değişiklikleri tekrar doğrular ve hash’e bağlı insan review approval’ı ister (`review.json`). |
| F8.6 | `complete` | Temiz ağaç, F0–F7 faz durumu, rapor şeması, blocking action ve review fingerprint güncelliği gibi completion kontrollerini yapar; `completion.json` ve PR açıklaması üretir. Push/PR/merge dış aksiyon kalır. |
 
**F8 gate’leri:** G8.1 rapor schema geçerli; G8.2 açık manuel öğelerin hepsine takip işi var; G8.3 DOCS işleri tamam; G8.4 güncel review approval ve gerekiyorsa son temiz verify; G8.5 temiz ağaç, F0–F7 tamam, valid rapor, F8 dışı blocker yok ve review’dan sonra kod değişmemiş.
 
## 7. Dependency ve migration kontrolleri
 
### 7.1 D1–D6
 
| Kural | Beklenti |
|---|---|
| D1 | Boot artifact’ları sıçrama hedefinin Boot pin’ine eşit. |
| D2 | Spring Framework artifact’ları hedef Boot BOM’u ile uyumlu. |
| D3 | Spring Cloud artifact’ları seçilmiş uyumlu train BOM’u ile uyumlu. |
| D4 | Policy’nin yasakladığı dependency kalmamalı; Jakarta’ya taşınan `javax` ile JDK’da kalan `javax` karıştırılmamalı. |
| D5 | Spring ve corporate group koordinatları tek sürümde çözülmeli. |
| D6 | Dynamic version, `LATEST`, `RELEASE`, range ve SNAPSHOT kalmamalı (yalnız belgelenmiş/onaylı istisna varsa ayrıca ele alınır). |
 
### 7.2 38 migration checklist konusu
 
Checklist tespiti statik bulguyu gösterebilir; runtime uyumluluğu tek başına ispatlamaz. Runbook severity’si **Blocking** olan uygulanabilir öğelerde kanıt gerekir.
 
| ID | Sıçrama | Konu |
|---|---|---|
| M30-01 | 2.7→3.0 | Jakarta EE import geçişi; JDK’da kalan `javax` ve JSR-305 istisnalarını koru. |
| M30-02 | 2.7→3.0 | Spring Security 6: SecurityFilterChain, authorizeHttpRequests, requestMatchers, EnableMethodSecurity. |
| M30-03 | 2.7→3.0 | Auto-configuration kayıtlarını spring.factories’ten AutoConfiguration.imports’a taşı; runtime kanıtı da gerekir. |
| M30-04 | 2.7→3.0 | Redis/metrics/HTTP header property rename’leri ve dış config. |
| M30-05 | 2.7→3.0 | Hibernate 6 koordinat, annotation, dialect, HQL ve sequence davranışı; DB doğrulaması. |
| M30-06 | 2.7→3.0 | Trailing slash matching değişikliği; endpoint smoke testi. |
| M30-07 | 2.7→3.0 | ConstructorBinding annotation konumu/package geçişi. |
| M30-08 | 2.7→3.0 | Sleuth → Micrometer Tracing; propagation uyumu. |
| M30-09 | 2.7→3.0 | Apache HttpClient 4 → 5 (RestTemplate kullanımı). |
| M30-10 | 2.7→3.0 | Feign/Cloud train/HTTP client uyumu. |
| M30-11 | 2.7→3.0 | ISO-8601 logging formatı ve log tüketicileri. |
| M30-12 | 2.7→3.0 | HandlerInterceptorAdapter → HandlerInterceptor. |
| M30-13 | 2.7→3.0 | Actuator httptrace → httpexchanges. |
| M30-14 | 2.7→3.0 | Dispatcher/error dahil Security authorization. |
| M35-01 | 3.0→3.5 | MockBean/SpyBean → MockitoBean/MockitoSpyBean; config sınıfındaki mock’ları testlere taşı. |
| M35-02 | 3.0→3.5 | `-parameters`, corporate parent ve BOM-only build doğrulaması. |
| M35-03 | 3.0→3.5 | Boot loader package değişikliğinin script/container etkisi. |
| M35-04 | 3.0→3.5 | Graceful shutdown varsayılanı ve deployment timeout’u. |
| M35-05 | 3.0→3.5 | Boot 3.1–3.5 birikmiş deprecation/property değişiklikleri. |
| M35-06 | 3.0→3.5 | Docker Compose/Testcontainers service connection ve runtime. |
| M40-01 | 3.5→4.0 | Jakarta EE 11, Servlet 6.1 ve Undertow desteğinin kalkması. |
| M40-02 | 3.5→4.0 | Production/test starter’larının modülerleşmesi; migration starter’larının geçiciliği. |
| M40-03 | 3.5→4.0 | Boot package taşıması; import, auto-config exclusion ve extension point’ler. |
| M40-04 | 3.5→4.0 | Jackson 3 package/JsonMapper özelleştirmesi; annotation package’lerini koru, JSON uyumunu test et. |
| M40-05 | 3.5→4.0 | Test annotation/client, mock initialization ve test slice değişikliği. |
| M40-06 | 3.5→4.0 | Spring Batch metadata/JDBC persistence semantiği. |
| M40-07 | 3.5→4.0 | Spring Retry artık managed değil; exact pin veya gözden geçirilmiş migration. |
| M40-08 | 3.5→4.0 | HTTP message converter özelleştirmesi/serialization değişikliği. |
| M40-09 | 3.5→4.0 | Hibernate 7 ve hibernate-processor annotation processing. |
| M40-10 | 3.5→4.0 | JSpecify nullability; Kotlin ve static analysis etkisi. |
| M40-11 | 3.5→4.0 | Persistence, MongoDB ve session property değişiklikleri. |
| M40-12 | 3.5→4.0 | Elasticsearch RestClient → Rest5Client. |
| M40-13 | 3.5→4.0 | Optional dependency, classic loader ve executable launch-script/jar packaging. |
| M40-14 | 3.5→4.0 | Corporate library’nin yeni platformu desteklediğini onaylı pin ile doğrula. |
| M40-15 | 3.5→4.0 | Kullanılan Spring proje major’ları: Framework, Security, Data, Batch, Kafka, AMQP, Integration, Session vb. |
| M41-01 | 4.0→4.1 | Boot 4.0’dan kaldırılan deprecation’ları release notes’a göre incele. |
| M41-02 | 4.0→4.1 | Deployment script’lerinde kaldırılan layertools jar mode yerine tools. |
| M41-03 | 4.0→4.1 | Boot 4.1 ile uyumlu Spring Cloud 2025.1 train; runbook minimumu 2025.1.2. |
 
## 8. Knowledge slotları
 
| Slot | Kullanıldığı yer | Gereklilik ve beklenen içerik |
|---|---|---|
| PRECHECKS | F0.7 | Her zaman; önkoşullar ve approvals. |
| CHANGE_REQUEST | IN-09 | Her zaman; CR biçimi ve doğrulama pattern’i. |
| ENT_LIB_PINS | IN-08, F4.2 | Her zaman plan/F4 bağlamında; enterprise parent ve library exact pin’leri, snapshot/commercial patch politikası. |
| TOOLING_APPROVAL | F3 | Her zaman; OpenRewrite plugin/recipe lisans ve güvenlik onayı. |
| TRACING_STACK | F4.5 | Yalnız 2.7→3.0’da Sleuth/Springfox bulunursa; Brave veya OTel/exporter ve W3C/B3 propagation. |
| LOG_FORMAT | F6 | Opsiyonel; log formatı kararı. |
| SMOKE_SUITE | F6.9 | Her zaman tanımlı; profile, tag veya test pattern’leri. |
| PERF | F6.11 | Opsiyonel/uygulanabilir; startup/performance/memory eşikleri ve manuel kanıt gereksinimi. |
| CONFIG_SERVER | F7.3 | Yalnız Config Server kullanılıyorsa; repository ve sahipler. |
| ENV_ORDER | IN-12, F7.5 | Her zaman; ortam sırası, change window, onay ve rollback planı. |
| DOCS | F8.4 | Her zaman; dokümantasyon, bildirim ve onay görevleri. |
 
## 9. Runbook/test/gerçek gate kodu arasındaki önemli uyuşmazlıklar
 
Aşağıdakiler dokümantasyon farkı değil, kaynak dosyaların davranış farkıdır. Gate evaluator ile ilgili test beklentisi aynı sonucu vermiyor. Bu yüzden yeni terminal uygulamasına “gate geçtiyse kesin kriter sağlanmıştır” varsayımı eklenmeden önce düzeltilmeli veya sözleşme olarak karara bağlanmalıdır.
 
| Gate | Runbook ve/veya test beklentisi | İncelenen evaluator davranışı | Etki |
|---|---|---|---|
| G1.2 | Runbook ve `packages/core/test/gates/g0-g2.test.ts` başarılı verify, baseline’dan az olmayan test sayısı, başarısız build/test’in reddini bekliyor. | `packages/core/src/gates/util.ts` içindeki `verifyVerdict`, `timedOut` dışında build exit code, failure/error ve baseline sayısını gate başarısızlığına eklemiyor. | G1.2 ölçüm özeti “tolerated” yazar; test sözleşmesiyle aynı değildir. |
| G2.2 | Runbook ve aynı gate test dosyası hedef-JDK verify/test sayısı kriterlerini uygulatmayı bekliyor. | G2.2 de aynı `verifyVerdict` yardımcı işlevini çağırıyor; dolayısıyla yalnız timeout kesin fail sebebi olur. | Build/test kırmızısı kriteri kaynak implementasyonda tam enforce edilmiyor. |
| G3.1 | Runbook dry-run patch ile gerçek run’ın eşitliğini gate şartı sayıyor; `packages/core/test/gates/g3-g4.test.ts` `patchEqual=false` durumunun başarısız olmasını bekliyor. | `packages/core/src/gates/g3.ts` sadece F3.1/F3.4 adım durumunu kontrol ediyor; `problems` her zaman boş kalıyor, `patchEqual` ölçüm olarak kaydedilse de evaluator gate’i fail etmiyor. | Dry-run/run farkı raporlanabilir ama kodda gate’i durdurmayabilir. Kaynak yorumunda Windows/CRLF farkını loglayıp fail etmemek özellikle belirtilmiş. |
| G4.1 | Runbook D1–D6’nın sıfır violation olmasını yazar; `packages/core/test/gates/g3-g4.test.ts` violation varsa fail bekler. | `packages/core/src/gates/g4.ts` violation sayısı ve rule dağılımını raporlar, fakat `verdict` çağrısına boş problem listesi verir; testten farklı olarak gate’i pass eder. | Dependency rule violation’ları görünür olup faz geçişini engellemeyebilir. Yorumda enterprise parent ara sıçrama uyumsuzluğu toleransı amaçlanmış görünür; mevcut kod bu toleransı belirli koşulla sınırlamıyor. |
| G6.1 | Runbook başarılı clean verify, sıfır failure/error ister; `packages/core/test/gates/g5-g6.test.ts` build veya test başarısızlığında fail bekler. | `packages/core/src/gates/g6.ts` F6.1’in `Passed` statüsü ve lifecycle data mevcutsa failure sayısını çıkarır ama `problems` boş döner. | Kaynakta test/build failure “tolerated” ölçümüyle gate’i geçebilir; test sözleşmesiyle uyumsuz. |
 
Bu statik karşılaştırma, test paketinin tamamının şu anda başarısız olduğunu kanıtlamaz; yalnız listelenen senaryolarda evaluator kaynağının beklenen gate sonucundan ayrıldığını gösterir. Gerçek geliştirme öncesi en az bu beş davranış için tek bir karar tablosu (runbook ↔ evaluator ↔ test) oluşturulmalıdır. Özellikle G3.1 Windows toleransı ve G4.1 ara sıçrama enterprise toleransı ayrı, dar ve testli kural olarak ele alınmalıdır.
 
## 10. Kanıt, rapor ve hassas veri
 
Çalışma artefact’ları proje altında `.spring-upgrade/` içinde tutulur:
 
| Yol / artefact | Rol |
|---|---|
| `policy.lock.json`, `knowledge.lock.json`, `inputs.json`, `upgrade-plan.lock.json` | Çalışmanın dayandığı hash’li policy/knowledge/input/plan sözleşmeleri. |
| `user-inputs.json` | Kullanıcının hedef, base branch, CR, startup ve beyan ettiği düzeltilebilir girdiler. |
| `state.json`, `approvals.json` | Faz/step durumu, deneme ve insan kararları. |
| `evidence/Jx/Fy/step/` | Step sonucu, gate facts, gate attempt, komut kayıtları ve ilgili kanıt. |
| `upgrade-report.json`, `upgrade-report.md` | Yapısal ve insan okunur nihai rapor. |
| `todo.md`, `developer-actions.md` | Analysis/Operations/Review/Completion işi ve bloke/manuel işler. |
| `pr-description.md` | İnsan tarafından açılacak PR için taslak; push/PR otomatik yapılmaz. |
| `llm/` | Hash’lenmiş slot çağrısı, doğrulama ve onay kayıtları; rapor edilen token kullanımı buradan toplanır. |
| Knowledge cache ve Artifactory catalog | Tekrar kullanım/sürüm bilgisi; cache, current policy pin’i yerine geçmez. |
 
Raw log’lar policy izin vermedikçe commit edilmez. Secret redaction kayıt/model çağrısından önce uygulanır. Token, username/password veya model credential’ı rapor, evidence, committed setting ya da source’a yazılmaz. Cost ancak çağrı kayıtları ve geçerli pricing config varsa tahmin edilir; token kullanımı ile parasal maliyet ayrı raporlanır.
 
## 11. Operasyon kuralları ve sınırlar
 
Runbook’taki 14 kuralın özeti:
 
1. **R1:** Policy ara sıçramalarını sırasıyla uygula; aradaki minor’ı atlama.
2. **R2:** F0 → her sıçrama için F1–F7 → F8 sabit sıradadır; N/A açıkça kaydedilir.
3. **R3:** Faz başına commit; automation, model ve manual değişikliklerini ayır.
4. **R4:** Deterministik recipe/codemod önce; bounded model sonra; manuel iş en son.
5. **R5:** Exact policy/onaylı knowledge pin’i; LATEST/RELEASE/range/SNAPSHOT yok.
6. **R6:** Her adım makine okunur kanıt üretir.
7. **R7:** Gate denemesi; ilk fail’de düzeltip devam, ikinci fail’de STOP ve rollback-to-phase-boundary.
8. **R8:** Test silme/zayıflatma, warning gizleme, test devre dışı bırakma, exclusions ile failure saklama, downgrade yok.
9. **R9:** Model faz, sürüm, dependency, gate, build file veya komut kararlarını alamaz.
10. **R10:** Hash ile record/replay, schema/semantic validation ve budget uygulanır.
11. **R11:** JDK/Maven/OS/settings parmak izi baseline’da kilitlenir; drift bloklar.
12. **R12:** Faz sınırında temiz çalışma ağacı; otomatik stash/push/PR yok.
13. **R13:** Desteklenmeyen/bloke işler gerekçe, sahip, konum, talimat ve doğrulama ile developer action’a dönüşür.
14. **R14:** Deterministik kural/replay ve küçük model önce; büyük model yalnız izin/budget varsa; knowledge refresh kontrollüdür.
 
Diğer açık sınırlar:
 
- Maven desteklenir; Gradle migration yoktur.
- Her hedef repo üzerinde aynı anda tek mutating process önerilir; cross-process repository lock yoktur.
- Model phase call counter’ı bellek içindedir; run token budget kayıtlar üzerinden hesaplanır.
- Metinsel patch doğrulaması semantiği kanıtlamaz; insan review zorunlu sınırdır.
- Gerçek corporate servis, credential, Java uygulaması, deployment ortamı ve canlı CI bu workspace’in testleriyle doğrulanmış olmaz.
- Native image, gerçek deployment/rollback, DB uyumluluğu ve canlı canary ayrıca doğrulanmalıdır.
- Git dışı klasörde veya detached HEAD’de engine koşamaz; Git ve temiz tree gereklidir.
 
## 12. Yeni terminal arayüzüne geçmeden önce doğrulanması gerekenler
 
Bu bölüm uygulama kararı değil, mevcut davranış analizinden çıkan açık kontrol listesidir:
 
- [ ] §9’daki gate tutarsızlıklarında geçerli sözleşme belirlenmeli; evaluator, test ve runbook tek davranışta birleştirilmeli.
- [ ] Hangi policy dosyasının otorite olduğu ve placeholder içeren örnek policy’nin ne şekilde engelleneceği açık olmalı; model sürüm uydurarak açığı kapatmamalı.
- [ ] Wizard’ın her kullanıcı girdisinin mevcut `user-inputs.json`/IN-01…IN-13 akışıyla uyumu doğrulanmalı; yeni paralel input kaydı oluşturulmamalı.
- [ ] Confluence scope/CQL, token, Artifactory repo/auth, Maven settings credentials ve model endpoint bilgileri oturum süresince tutulmalı; log/rapor/proje dosyasına yazılmamalı.
- [ ] Confluence rehberinin “görüntülenmesi”, cache refresh ve onaylı knowledge lock üretimi birbirinden ayrılmalı; fetched page otomatik onay sayılmamalı.
- [ ] Artifactory catalog’un informational/availability kontrolü ile F0.8’in gerçek recipe/pin resolution doğrulaması birbirine karıştırılmamalı.
- [ ] Hedef seçimi `policy.chain.allowedTargets`, exact pins, Java/Cloud minimumları ve `stopsBetween` ile yapılmalı; ara sıçrama atlanmamalı.
- [ ] Mevcut engine’in plan onayı, per-step approval, gate blocker, restart/recover ve cancellation davranışı wizard tarafından bypass edilmemeli.
- [ ] Hangi işlemin “confirm” öncesinde read-only olduğu, hangi işlemin proje dosyası veya `.spring-upgrade/` kanıtı yazdığı net ayrılmalı.
- [ ] Raporun gerçek engine report ve token/cost kayıtlarıyla uyumu sınanmalı; model token usage’dan parasal maliyet ancak pricing eksiksizse üretilmeli.
- [ ] Güncel mimari kararına göre wizard mevcut `packages/cli/` komutu olmalı; core/engine kopyalanmamalı ve VS Code extension bu iş için değiştirilmemeli.
 
## 13. Kaynak yollarını okuma notu
 
Bu belgedeki `packages/...`, `docs/...` ve `README.md` yolları yalnızca inceleme sırasında kaynak uygulamada dosyanın bulunduğu yeri gösterir. Her yolun amacı ve içindeki işlem akışı §2’de açıklanmıştır; plan klasörü başka yere taşındığında bu kaynaklara erişilmesi gerekmez.
 
 