# MiyaNoKagami 管理员认证

[认证处理](../src/lib/server/api/auth.ts)与[凭证校验](../src/lib/server/api/credentials.ts)已实现。 参见 [HTTP API v1](api.md) 和[配置存储](settings.md)。面板只有一个管理员，不提供注册、用户管理、在线改密、找回密码或独立 API Key。多台设备可各自登录。

## 1. 部署凭证

通过 [Workers Secrets](https://developers.cloudflare.com/workers/configuration/secrets/) 注入，开发时仅使用被 Git 忽略的本机测试值。本地执行 `pnpm admin:password`，详见[配置步骤](../README.md#管理员认证-api)。缺失或无效时关闭管理员认证并返回 503，不影响探针上报，不创建默认账号。

| Secret | 内容 |
|---|---|
| `ADMIN_USERNAME` | 唯一管理员的用户名 |
| `ADMIN_PASSWORD_PHC` | PBKDF2-HMAC-SHA256 的 PHC 字符串，格式见下文 |
| `ADMIN_JWT_SECRET` | 独立生成的 32 个随机字节，标准 Base64 编码，仅服务端使用 |

与探针的 `PSK_MASTER_KEY_V1` 隔离。禁止将 Secret、密码、JWT、Cookie、认证头或完整登录请求写入日志、错误响应、静态资源或配置表。

### 密码生成与验证

管理员自行设置密码，在本机离线交互输入且不回显。生成工具每次取 16 字节密码学安全随机盐，使用 PBKDF2-HMAC-SHA256 派生 32 字节摘要，**默认生成 10,000 次迭代**，允许部署者指定更高次数。只将完整的 PHC 字符串写入 `ADMIN_PASSWORD_PHC`。不使用额外 Pepper，不复用 JWT 根密钥参与密码计算。

默认生成格式如下，尖括号表示占位符。采用 [PHC 字符串格式](https://github.com/P-H-C/phc-string-format/blob/master/phc-sf-spec.md)与 [RustCrypto 的 PBKDF2 参数约定](https://github.com/RustCrypto/password-hashes/blob/pbkdf2-v0.12.2/pbkdf2/src/simple.rs#L181-L228)。

```text
$pbkdf2-sha256$i=10000,l=32$<salt>$<digest>
```

- **兼容外部生成器。** 按参数名解析 `pbkdf2-sha256`，不依赖参数顺序、固定前缀样例或本地生成工具。盐与摘要使用无填充标准 Base64。按记录中的正整数 `i` 验证，10,000 仅是生成默认值，不作为验证下限、上限或缺参回退值。可选的 `l` 以字节计，须与解码后的摘要长度一致，省略时从摘要推断。可接受运行时支持的其他盐和摘要长度。
- **拒绝错误配置。** 只从部署 Secret 读取参数。算法不符、缺少迭代次数、重复或未知参数、非法编码、空盐或摘要、整数溢出及运行时不支持的参数均按配置错误处理，返回 503，不截断、不降级。不同库的专用字符串格式需先转换为上述 PHC 约定。
- **登录校验。** 使用 [Workers 原生 Web Crypto](https://developers.cloudflare.com/workers/runtime-apis/web-crypto/) 的 PBKDF2 和 SHA-256，对管理员输入的原始 UTF-8 字节派生摘要，调用 deriveBits 时将字节数换算为位数。常量时间比较等长摘要，用户名错误时保持相同运算路径。JWT 验证与刷新不执行密码派生。
- 先检查来源、请求体和字段，再查[全局和单来源的单项封禁缓存](settings.md#4-动态状态)。命中时可直接返回 429，Retry-After 取到解禁时刻的剩余秒数并向上取整。无有效封禁提示仍须通过 D1 原子申请额度，最后才验证密码。首版按 UTC 分钟固定窗口限制单来源 5 次、全局 30 次，先检查全局额度再分配来源记录。来源取可信边缘提供的客户端地址，用独立用途密钥计算摘要，禁止信任客户端自行填写的转发头。超额返回 429，过期窗口可回收。

### 迭代次数与升级

**强烈建议付费套餐用户，或今后 Workers 放宽 CPU 限制后的部署者，提高迭代次数。** 以 [OWASP 对 PBKDF2-HMAC-SHA256 的当前建议](https://cheatsheetseries.owasp.org/cheatsheets/Password_Storage_Cheat_Sheet.html#pbkdf2)（600,000 次）为目标，在目标运行时验证参数支持和完整登录的 CPU 消耗，选择能稳定运行的高迭代次数。

10,000 次是针对 [Workers Free 每次 HTTP 请求 10 ms CPU 预算](https://developers.cloudflare.com/workers/platform/limits/)的性能折中，低于上述安全建议。项目本地 workerd 仅测得 10,000 次派生的单次 CPU 中位数约 1 ms，未验证线上完整登录。摘要泄露后，较低迭代次数会降低离线猜测成本，在线限流无法保护已泄露的摘要。请使用足够长、独有且难以猜测的密码。

升级时重新输入密码，用新随机盐和更高迭代次数生成完整 PHC，替换 `ADMIN_PASSWORD_PHC` 后重新部署。仅编辑 `i` 会使摘要失配。即使沿用原密码，完整 PHC 变化也会使原 JWT 和会话缓存失效，管理员需重新登录。无需修改 API 或迁移 D1。

## 2. JWT 签发与验证

使用成熟 JOSE 实现，固定 HS256，拒绝其他算法。根密钥长期保存在 Secret，**每天自动变化的是签名工作密钥**。不保存周期密钥，不需要定时任务、D1 密钥行或 Worker 启动钩子。

1. 以解码后的根密钥为输入，按 [HKDF-SHA256](https://www.rfc-editor.org/rfc/rfc5869.html) 用不同用途标签分离凭证版本、来源限流、Access 和 Refresh 密钥。凭证版本用独立密钥对用户名与完整 PHC 的无歧义编码做 HMAC-SHA256。绑定根密钥和凭证，避免把密码摘要直接用作签名密钥。
2. 周期为 `floor(iat / 86400)`。签名派生上下文绑定服务名、版本、凭证版本、用途和周期。所有实例采用相同编码，输出 32 字节。编码见下文和[独立测试向量](../tests/auth.test.mjs)。可在实例内按完整上下文缓存不可导出的 CryptoKey。
3. Header 的 `kid` 为规范十进制周期，`typ` 分别为 `at+jwt` 和 `rt+jwt`。固定 `iss=miyanokagami`、`sub=admin`，`aud` 分别为 `miyanokagami-api` 和 `miyanokagami-refresh`。两种令牌均包含随机 UUID 会话标识 `sid`、每次签发独立随机的 `jti`、整数秒 `iat` 和 `exp`，Refresh 另含轮换代数 `generation`。不放设备数据和密码材料。
4. 由接口决定可接受用途，先限制长度和候选周期，再验签、核对类型、受众、签发者、身份、字段类型、签发时间、有效期和周期匹配。Access 只候选当日及前一日，Refresh 候选当日及前七日。拒绝未来签发、超长寿命和 `now >= exp`。禁止依据任意外部地址取钥。参见 [JWT 分类验证建议](https://www.rfc-editor.org/rfc/rfc8725.html#section-3.12)。

派生使用空盐。HKDF 的 info 为下列数组经 JSON.stringify 紧凑编码后的 UTF-8 字节，所有元素都是字符串。

- `["miyanokagami","v1","credential"]` 用于对 `[username,完整PHC]` 的同样编码做 HMAC。
- `["miyanokagami","v1","source"]` 用于对边缘 CF-Connecting-IP 的 UTF-8 字节做 HMAC。缺失时共用 unknown 桶。两个摘要均为无填充 Base64URL。
- `["miyanokagami","v1",用途,凭证版本,kid]` 用于签名，用途为 `access` 或 `refresh`。令牌上限为 2048 个 ASCII 字符。

SSR 内部调用遵循 [API 访问边界](api.md#11-ssr-访问边界)，通过与外部请求相同的令牌和会话验证。页面不得自行解码 JWT 决定权限或读取会话缓存。

## 3. 登录与刷新

| 条件 | 普通登录 | 勾选“七天内不需要再次登录” |
|---|---|---|
| 会话截止 S | 登录时刻 + 3600 | 登录时刻 + 604800 |
| Access 截止 | S | min(签发时刻 + 3600, S) |
| Refresh 截止 | 不签发 | 始终为 S |
| Cookie | 会话 Cookie | 持久化至各自令牌截止 |

浏览器 Cookie 名为 `__Host-kagami-access` 和 `__Host-kagami-refresh`，均设置 Secure、HttpOnly、SameSite=Strict、Path=/，不设 Domain。持久化时 Max-Age 只取剩余秒数。浏览器恢复会话不能绕过服务端截止时间。所有 Cookie 模式 POST（包括登录）强制同源 Origin，拒绝缺失或跨源。独立 Bearer 客户端可无 Origin，有 Origin 时同样检查同源。默认不开放跨域凭证访问。

**登录。** 创建随机 sid，写入 [auth_session](settings.md) 后才返回 JWT。绑定凭证版本和模式，普通会话不存刷新字段。首版最多五个有效会话，新增时原子淘汰最早会话并尝试删除其缓存。清理已过期会话。

**刷新。** 检查 Refresh JWT 后直接读 D1，检查会话、模式、凭证版本、绝对截止、代数与原始 JWT 的 SHA-256 摘要。生成一对新 JWT，使用旧 revision、代数、摘要和未到期条件原子更新同一行，代数递增。只有成功提交者能返回新凭证。失败不覆盖新状态，禁止无条件重试。旧令牌不能再刷新。遵循 [Refresh Token 轮换原则](https://www.rfc-editor.org/rfc/rfc9700.html#section-4.14)。

首版只保存当前刷新摘要。并发失败者在更新冲突时收到 409，已失效的旧令牌返回 401。若服务器提交后响应丢失且客户端无法取得新凭证，需要重新登录。正常刷新保留 sid，不撤销尚未到期的 Access JWT。

## 4. 统一会话验证

所有管理业务请求共用同一条路径，先校验 Access JWT，通过后才允许按 sid 访问缓存。登录、刷新、注销及限流涉及状态变更，直接由 D1 裁决。

1. 读取 `auth:v1:<credential_version>:<sid>`。KV 使用默认读取 cacheTtl 60 秒，写入 expirationTtl 60 秒。仅缓存有效会话的版本、模式、remember 和绝对截止时间，禁止缓存 JWT、刷新摘要或完整会话行。
2. 命中且模式、版本、时间有效即可放行。检查令牌和会话各自的到期时间。命中不续写缓存，无额外信任窗口。
3. 未命中、损坏或 KV 不可用时按单键查询 D1 最新状态。缺失或失效返回 401，必要的 D1 查询失败返回 503。有效时尽力回填 KV，禁止将不存在的会话作为权威拒绝缓存。KV 写入失败不影响已确认的结果。

## 5. 注销与紧急撤销

普通注销先删除 D1 会话，再尽力删除 KV 并清除客户端凭证。删除后旧 Refresh JWT 无法刷新。已复制的 Access JWT 仍可能命中其他节点的旧缓存，也可能遇到在途回填。**60 秒是缓存参数，不保证全球撤销时限。** 采用[最终一致性的 KV](https://developers.cloudflare.com/kv/concepts/how-kv-works/)时接受这段延迟。

紧急撤销时先隔离受影响的旧部署，替换 `ADMIN_JWT_SECRET`，怀疑密码泄露时一并更换密码摘要，重新部署并确认旧版本不再接收请求。新实例验签失败且使用新的缓存命名空间。无需扫描清空共享 KV。避免恢复旧 Secret 组合，防止尚未到期的旧令牌重新有效。常规重启或同凭证重新部署保留登录状态。固定派生无法防止已泄露的根密钥和凭证上下文被用于计算其他周期密钥。

## 6. 实现验收

- 用独立实现生成测试向量，覆盖默认 10,000 次、更低和更高次数、可选长度、参数换序、不同盐长和 UTF-8 密码。验证错误配置返回 503、错误密码返回 401。分别测量密码派生与完整登录的 CPU 成本。
- 无 SSR 页面时分别用两种模式完成四个 API。覆盖无配置、错误密码、登录限流、跨源、混合凭证、Cookie 属性与响应脱敏。
- 固定时钟验证普通登录第 3599 秒有效、第 3600 秒失效。免登录在第 604799 秒刷新只得一秒余期，第 604800 秒两种 JWT 都失效。
- 验证跨 UTC 零点、多实例派生一致、错误用途、错误周期、修改凭证、重启时保留原 KV 及旧版本隔离。
- 并发提交同一 Refresh JWT 最多一次成功。覆盖旧 JWT 重放、刷新与注销竞争、响应丢失、D1 失败和 KV 失效延迟。
- 验证有效缓存不查询 D1，损坏或缺失时回源，伪造或过期 JWT 在接触 KV 前拒绝。注销残留缓存不能恢复刷新资格。
