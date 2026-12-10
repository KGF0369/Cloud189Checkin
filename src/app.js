require("dotenv").config();
const crypto = require("crypto");
const {
  CloudClient,
  FileTokenStore,
  logger: sdkLogger,
} = require("cloud189-sdk");
const recording = require("log4js/lib/appenders/recording");
const accounts = require("../accounts");
const { mask, delay } = require("./utils");
const push = require("./push");
const { log4js, cleanLogs, catLogs } = require("./logger");
const tokenDir = ".token";

sdkLogger.configure({
  isDebugEnabled: process.env.CLOUD189_VERBOSE === "1",
});

// 个人任务签到
const doUserTask = async (cloudClient, logger) => {
  const result = await cloudClient.userSign()
  const netdiskBonus = result.isSign ? 0 : result.netdiskBonus
  logger.info(`个人签到任务: 获得 ${netdiskBonus}M 空间`);
};

// 取 SSON cookie 裸值（不带 "SSON=" 前缀），兼容多种字段名
// 优先级：账号对象里的字段 > 全局 TY_SSON
const getSsonCookie = (account) =>
  account.sson || account.ssonCookie || account.cookie || process.env.TY_SSON || "";

// 生成稳定的 token 缓存文件名，保证 GitHub Cache 能跨次复用
const tokenKey = (account, ssonCookie) => {
  if (account.userName) return String(account.userName);
  if (!ssonCookie) return "sson-empty";
  return "sson-" + crypto.createHash("sha256").update(ssonCookie).digest("hex").slice(0, 16);
};

// 单个账号执行：优先用缓存 token，其次 SSON cookie，最后才回落账密
const run = async (account, userSizeInfoMap, logger) => {
  const { userName, password } = account;
  const ssonCookie = getSsonCookie(account);
  const id = tokenKey(account, ssonCookie);

  // 三种凭证都没有就跳过
  if (!userName && !password && !ssonCookie) {
    logger.log("未找到任何凭证（userName/password 或 sson），跳过");
    return;
  }

  const before = Date.now();
  try {
    logger.log("开始执行");
    const tokenStore = new FileTokenStore(`${tokenDir}/${id}.json`);
    const cloudClient = new CloudClient({
      username: userName,
      password,
      ssonCookie, // 裸 SSON 值；SDK 内部会拼成 Cookie: SSON=xxx
      token: tokenStore, // 复用 GitHub Cache 里的 token，避免每次都重新登录
    });

    // 触发登录（内部按 缓存token > refresh > ssonCookie > 账密 顺序尝试）
    const beforeUserSizeInfo = await cloudClient.getUserSizeInfo();
    userSizeInfoMap.set(id, {
      cloudClient,
      userSizeInfo: beforeUserSizeInfo,
      logger,
    });
    await Promise.all([doUserTask(cloudClient, logger)]);
  } catch (e) {
    if (e.response) {
      logger.log(`请求失败: ${e.response.statusCode}, ${e.response.body}`);
    } else {
      logger.error(e);
    }
    if (e.code === "ECONNRESET" || e.code === "ETIMEDOUT") {
      logger.error("请求超时");
      throw e;
    }
  } finally {
    logger.log(
      `执行完毕, 耗时 ${((Date.now() - before) / 1000).toFixed(2)} 秒`
    );
  }
};

// 若 accounts.js 没读到账号，但配了全局 TY_SSON，则构造一个单账号
if (accounts.length === 0 && process.env.TY_SSON) {
  accounts.push({
    userName: process.env.TY_USERNAME || "sson-account",
    sson: process.env.TY_SSON,
  });
}

// 开始执行程序
async function main() {
  // 用于统计实际容量变化
  const userSizeInfoMap = new Map();
  for (let index = 0; index < accounts.length; index++) {
    const account = accounts[index];
    const ssonCookie = getSsonCookie(account);
    const id = tokenKey(account, ssonCookie);
    const userNameInfo = mask(String(id), 3, 7);
    const logger = log4js.getLogger(String(id));
    logger.addContext("user", userNameInfo);
    await run(account, userSizeInfoMap, logger);
  }

  // 数据汇总
  for (const [
    id,
    { cloudClient, userSizeInfo, logger },
  ] of userSizeInfoMap) {
    const afterUserSizeInfo = await cloudClient.getUserSizeInfo();
    logger.log(
      `个人容量：⬆️  ${(
        (afterUserSizeInfo.cloudCapacityInfo.totalSize -
          userSizeInfo.cloudCapacityInfo.totalSize) /
        1024 /
        1024
      ).toFixed(2)}M/${(
        afterUserSizeInfo.cloudCapacityInfo.totalSize /
        1024 /
        1024 /
        1024
      ).toFixed(2)}G`,
      `家庭容量：⬆️  ${(
        (afterUserSizeInfo.familyCapacityInfo.totalSize -
          userSizeInfo.familyCapacityInfo.totalSize) /
        1024 /
        1024
      ).toFixed(2)}M/${(
        afterUserSizeInfo.familyCapacityInfo.totalSize /
        1024 /
        1024 /
        1024
      ).toFixed(2)}G`
    );
  }
}

(async () => {
  try {
    await main();
    // 等待日志文件写入
    await delay(1000);
  } finally {
    const logs = catLogs();
    const events = recording.replay();
    const content = events.map((e) => `${e.data.join("")}`).join("  \n");
    push("天翼云盘自动签到任务", logs + content);
    recording.erase();
    cleanLogs();
  }
})();
