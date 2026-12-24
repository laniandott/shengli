import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const CycleEngine = require('./algorithm.js');

// 可复现的伪随机数生成器 (Mulberry32)
function mulberry32(seed) {
  let a = seed >>> 0;
  return function () {
    a |= 0;
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function randNormal(rng, mean = 0, std = 1) {
  const u1 = Math.max(1e-7, rng());
  const u2 = rng();
  return mean + std * Math.sqrt(-2 * Math.log(u1)) * Math.cos(2 * Math.PI * u2);
}

// 生成 6 类真实人群的生理期历史与观测序列
function generateUser(scenario, rng) {
  const nCycles = 18;
  const trueLengths = [];
  const baseMu = Math.round(25 + rng() * 9); // 25–34 天

  for (let t = 0; t < nCycles; t++) {
    let len = baseMu;
    if (scenario === 'regular') {
      len = baseMu + randNormal(rng, 0, 1.0);
    } else if (scenario === 'moderate') {
      len = baseMu + randNormal(rng, 0, 2.5);
    } else if (scenario === 'drifting') {
      // 周期在一年半内缓慢漂移 +4 天（模拟作息/年龄/减脂等变化）
      const drift = (t / nCycles) * 4.5 * (rng() > 0.5 ? 1 : 1);
      len = baseMu + drift + randNormal(rng, 0, 1.4);
    } else if (scenario === 'outlier') {
      // 平时比较规律，偶尔因熬夜/压力/生病推迟 7–13 天
      const isStress = rng() < 0.16;
      len = baseMu + randNormal(rng, 0, 1.3) + (isStress ? 7 + rng() * 6 : 0);
    } else if (scenario === 'skipped') {
      // 平时比较规律，但有 18% 概率用户忘记打卡一次（导致观测间隔翻倍）
      len = baseMu + randNormal(rng, 0, 1.5);
    } else if (scenario === 'irregular') {
      // 高波动 / 轻微 PCOS 特征（右偏分布）
      const skew = Math.abs(randNormal(rng, 0, 4.2));
      len = baseMu + randNormal(rng, 0, 2.8) + (rng() < 0.35 ? skew : 0);
    }
    trueLengths.push(Math.max(18, Math.min(48, Math.round(len))));
  }

  // 构建打卡日期（如果是 skipped 场景，随机丢弃部分打卡）
  const entries = [{ startDate: '2025-01-01' }];
  let cur = '2025-01-01';
  const evalTargets = []; // 每次有效“非漏记”目标：{ entryIndex, trueNextLen }

  for (let t = 0; t < trueLengths.length; t++) {
    cur = CycleEngine.addDays(cur, trueLengths[t]);
    const shouldSkip = scenario === 'skipped' && t >= 2 && t < trueLengths.length - 1 && rng() < 0.22;
    if (!shouldSkip) {
      entries.push({ startDate: cur });
      evalTargets.push({
        histEntryCount: entries.length - 1,
        targetLen: trueLengths[t],
        rawPrevInterval: CycleEngine.diffDays(entries[entries.length - 2].startDate, cur)
      });
    }
  }
  return { entries, evalTargets };
}

function runScenario(scenario, users = 120, seed = 42) {
  const rng = mulberry32(seed);
  const baselines = CycleEngine._internal.baselines;
  const algos = ['fixed28', 'simpleMean', 'wma3', 'ewma', 'HBG_Engine'];
  const stats = {};
  for (const a of algos) {
    stats[a] = { absErr: 0, sqErr: 0, hit1: 0, hit2: 0, hit3: 0, in80: 0, n: 0 };
  }

  for (let u = 0; u < users; u++) {
    const { entries } = generateUser(scenario, rng);
    // 前向滚动：从至少 2 个历史周期（3次记录）开始预测下一次
    for (let i = 3; i < entries.length; i++) {
      const histEntries = entries.slice(0, i);
      const actualGap = CycleEngine.diffDays(entries[i - 1].startDate, entries[i].startDate);
      // 跳过明显漏记的“目标间隔”（只评测真实未漏记的周期到来日）
      if (actualGap > 50) continue;

      const rawHistCycles = [];
      for (let k = 1; k < histEntries.length; k++) {
        rawHistCycles.push(CycleEngine.diffDays(histEntries[k - 1].startDate, histEntries[k].startDate));
      }

      const hbgRes = CycleEngine.analyze(histEntries, histEntries[histEntries.length - 1].startDate);
      const preds = {
        fixed28: baselines.fixed28(),
        simpleMean: baselines.simpleMean(rawHistCycles),
        wma3: baselines.wma3(rawHistCycles),
        ewma: baselines.ewma(rawHistCycles, 0.35),
        HBG_Engine: hbgRes.prediction.predictedLength
      };

      for (const a of algos) {
        const err = Math.abs(preds[a] - actualGap);
        stats[a].absErr += err;
        stats[a].sqErr += err * err;
        if (err <= 1) stats[a].hit1++;
        if (err <= 2) stats[a].hit2++;
        if (err <= 3) stats[a].hit3++;
        if (a === 'HBG_Engine') {
          if (actualGap >= hbgRes.prediction.window80.minDays && actualGap <= hbgRes.prediction.window80.maxDays) {
            stats[a].in80++;
          }
        }
        stats[a].n++;
      }
    }
  }

  return { scenario, stats };
}

const scenarios = ['regular', 'moderate', 'drifting', 'outlier', 'skipped', 'irregular'];
const labels = {
  regular: '极规律 (σ≈1.0d)',
  moderate: '一般波动 (σ≈2.5d)',
  drifting: '缓慢漂移 (+4.5d)',
  outlier: '偶发压力异常值',
  skipped: '偶尔忘记打卡漏记',
  irregular: '高波动/右偏型'
};

console.log('=== HBG-CycleEngine 多场景前向滚动回测 (每场景 120 位模拟用户) ===\n');

for (let i = 0; i < scenarios.length; i++) {
  const sc = scenarios[i];
  const { stats } = runScenario(sc, 120, 2026 + i * 17);
  console.log(`【${labels[sc]}】 (有效评测次数: ${stats.HBG_Engine.n})`);
  console.log('  算法          | MAE(天) | RMSE(天) | ±1天命中 | ±2天命中 | ±3天命中 | 80%区间覆盖');
  console.log('  --------------+---------+----------+----------+----------+----------+------------');
  for (const a of ['fixed28', 'simpleMean', 'wma3', 'ewma', 'HBG_Engine']) {
    const s = stats[a];
    const mae = (s.absErr / s.n).toFixed(2);
    const rmse = Math.sqrt(s.sqErr / s.n).toFixed(2);
    const h1 = ((s.hit1 / s.n) * 100).toFixed(1) + '%';
    const h2 = ((s.hit2 / s.n) * 100).toFixed(1) + '%';
    const h3 = ((s.hit3 / s.n) * 100).toFixed(1) + '%';
    const cov = a === 'HBG_Engine' ? ((s.in80 / s.n) * 100).toFixed(1) + '%' : '   -   ';
    const name = a === 'HBG_Engine' ? '★ HBG_Engine' : a.padEnd(12);
    console.log(
      `  ${name.padEnd(13)} | ${mae.padStart(7)} | ${rmse.padStart(8)} | ${h1.padStart(8)} | ${h2.padStart(8)} | ${h3.padStart(8)} | ${cov.padStart(10)}`
    );
  }
  console.log('');
}
