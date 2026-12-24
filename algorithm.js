/**
 * HBG-CycleEngine: 分层贝叶斯 + 广义泊松 + 漏记检测 + Huber 鲁棒卡尔曼状态空间混合预测引擎
 *
 * 算法依据：
 * 1. Li et al. (2022, NeurIPS / Columbia & Clue): Generalized Poisson 生成式周期建模与过离散校准
 * 2. SkipTrack (2025, Apple Women's Health Study): 贝叶斯漏记检测 (Skip Detection) 机制
 * 3. 分层贝叶斯部分池化 (Partial Pooling) + 一维 Huber 鲁棒卡尔曼滤波 (Robust State-Space)
 * 4. 在线条件更新 (Online Hazard Conditioning) + 前向滚动自适应集成 (Walk-Forward Stacking)
 */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) {
    module.exports = factory();
  } else {
    root.CycleEngine = factory();
  }
})(typeof self !== 'undefined' ? self : this, function () {
  'use strict';

  // 人群先验参数（参考 Apple Women's Health Study & Clue 大样本统计）
  const PRIOR_MEAN = 29.0;
  const PRIOR_STD = 3.2;
  const PRIOR_WEIGHT = 1.05; // 等效伪观测次数（冷启动平滑，积累数据后快速让位给个人规律）
  const DEFAULT_PERIOD_LEN = 5.0;
  const MIN_VALID_CYCLE = 15;
  const MAX_SINGLE_CYCLE = 50;
  const DAY_MS = 86400000;

  // ---------------- 日期工具（统一 UTC 午夜，消除时区/夏令时误差） ----------------
  function parseDate(dateStr) {
    if (!dateStr || typeof dateStr !== 'string') return null;
    const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(dateStr.trim());
    if (!m) return null;
    const y = Number(m[1]), mo = Number(m[2]), d = Number(m[3]);
    const ms = Date.UTC(y, mo - 1, d);
    const dt = new Date(ms);
    if (dt.getUTCFullYear() !== y || dt.getUTCMonth() !== mo - 1 || dt.getUTCDate() !== d) {
      return null;
    }
    return ms;
  }

  function formatDate(ms) {
    const dt = new Date(ms);
    const y = dt.getUTCFullYear();
    const m = String(dt.getUTCMonth() + 1).padStart(2, '0');
    const d = String(dt.getUTCDate()).padStart(2, '0');
    return `${y}-${m}-${d}`;
  }

  function todayStr() {
    const now = new Date();
    const y = now.getFullYear();
    const m = String(now.getMonth() + 1).padStart(2, '0');
    const d = String(now.getDate()).padStart(2, '0');
    return `${y}-${m}-${d}`;
  }

  function diffDays(startStr, endStr) {
    const a = parseDate(startStr);
    const b = parseDate(endStr);
    if (a === null || b === null) return null;
    return Math.round((b - a) / DAY_MS);
  }

  function addDays(dateStr, days) {
    const a = parseDate(dateStr);
    if (a === null) return null;
    return formatDate(a + Math.round(days) * DAY_MS);
  }

  // ---------------- 数学辅助函数 ----------------
  function clamp(v, lo, hi) {
    return Math.max(lo, Math.min(hi, v));
  }

  function median(arr) {
    if (!arr.length) return PRIOR_MEAN;
    const s = arr.slice().sort((a, b) => a - b);
    const mid = Math.floor(s.length / 2);
    return s.length % 2 ? s[mid] : (s[mid - 1] + s[mid]) / 2;
  }

  function mad(arr, med) {
    if (arr.length < 2) return PRIOR_STD;
    const m = med !== undefined ? med : median(arr);
    const devs = arr.map((x) => Math.abs(x - m));
    return Math.max(1.0, 1.4826 * median(devs));
  }

  function normalLogPdf(x, mu, sigma) {
    const s = Math.max(sigma, 0.5);
    const z = (x - mu) / s;
    return -0.5 * z * z - Math.log(s) - 0.9189385332046727;
  }

  // Stirling/Lanczos 近似 ln(n!)
  const logFactCache = [0, 0];
  function logFactorial(n) {
    if (n <= 1) return 0;
    if (logFactCache[n] !== undefined) return logFactCache[n];
    for (let i = logFactCache.length; i <= n; i++) {
      logFactCache[i] = logFactCache[i - 1] + Math.log(i);
    }
    return logFactCache[n];
  }

  /**
   * 广义泊松分布 PMF (Consul & Jain / Li et al. 2022)
   * E[X] = lambda1 / (1 - lambda2), Var[X] = lambda1 / (1 - lambda2)^3
   */
  function buildGeneralizedPoissonPMF(mu, variance, minD = 14, maxD = 70) {
    const safeMu = clamp(mu, 18, 48);
    const safeVar = clamp(variance, 0.9, 100);
    // 计算离散参数 lambda2
    const ratio = safeMu / safeVar;
    let lambda2 = 1 - Math.sqrt(ratio);
    // 欠离散时适度负值，过离散时适度正值，防止尾部截断失真
    lambda2 = clamp(lambda2, -0.35, 0.55);
    const lambda1 = safeMu * (1 - lambda2);

    const probs = new Map();
    let total = 0;

    for (let x = minD; x <= maxD; x++) {
      const inner = lambda1 + lambda2 * x;
      let p = 0;
      if (inner > 0 && lambda1 > 0) {
        const logP =
          Math.log(lambda1) +
          (x - 1) * Math.log(inner) -
          inner -
          logFactorial(x);
        if (Number.isFinite(logP) && logP > -50) {
          p = Math.exp(logP);
        }
      }
      probs.set(x, p);
      total += p;
    }

    // 当个体方差明显小于均值（常见规律/微波动周期，如 σ=1~3d < √29≈5.4）时，
    // 广义泊松存在数学下界，按欠离散程度平滑提升精准高斯核权重，避免 80% 区间过宽
    const gpWeight = clamp((safeVar / safeMu - 0.15) / 0.65, 0.05, 0.85);
    const normWeight = 1 - gpWeight;

    const sigma = Math.sqrt(safeVar);
    let normTotal = 0;
    const normMap = new Map();
    for (let x = minD; x <= maxD; x++) {
      const np = Math.exp(normalLogPdf(x, safeMu, sigma));
      normMap.set(x, np);
      normTotal += np;
    }

    const out = [];
    let finalSum = 0;
    for (let x = minD; x <= maxD; x++) {
      const pGP = total > 0 ? probs.get(x) / total : 0;
      const pN = normTotal > 0 ? normMap.get(x) / normTotal : 0;
      const p = gpWeight * pGP + normWeight * pN;
      out.push({ day: x, prob: p });
      finalSum += p;
    }
    for (const item of out) {
      item.prob = finalSum > 0 ? item.prob / finalSum : 0;
    }
    return out;
  }

  function pmfQuantile(pmf, q) {
    let acc = 0;
    for (const item of pmf) {
      acc += item.prob;
      if (acc >= q) return item.day;
    }
    return pmf[pmf.length - 1].day;
  }

  function pmfMean(pmf) {
    let s = 0;
    for (const item of pmf) s += item.day * item.prob;
    return s;
  }

  function pmfMode(pmf) {
    let best = pmf[0];
    for (const item of pmf) {
      if (item.prob > best.prob) best = item;
    }
    return best.day;
  }

  // ---------------- 记录整理与 SkipTrack 漏记检测 ----------------
  function normalizeEntries(entries) {
    if (!Array.isArray(entries)) return [];
    const seen = new Map();
    for (const e of entries) {
      if (!e || !e.startDate) continue;
      const ms = parseDate(e.startDate);
      if (ms === null) continue;
      const key = formatDate(ms);
      const endMs = e.endDate ? parseDate(e.endDate) : null;
      const periodLen =
        endMs !== null && endMs >= ms
          ? clamp(Math.round((endMs - ms) / DAY_MS) + 1, 1, 14)
          : null;
      seen.set(key, {
        id: e.id || key,
        startDate: key,
        endDate: endMs !== null && endMs >= ms ? formatDate(endMs) : null,
        periodLen,
        note: typeof e.note === 'string' ? e.note.trim() : '',
        ms
      });
    }
    return Array.from(seen.values()).sort((a, b) => a.ms - b.ms);
  }

  /**
   * 贝叶斯漏记检测 (灵感来自 SkipTrack 2025)
   * 判断每个相邻记录间隔是 1 个真实周期，还是忘记打卡导致的 2/3/4 个周期合并
   */
  function detectSkips(rawIntervals) {
    if (!rawIntervals.length) return [];

    // 稳健初始估计：只用合理区间 (18-45天) 与人群先验结合
    const plausible = rawIntervals
      .map((r) => r.length)
      .filter((d) => d >= 18 && d <= 45);

    let mu =
      plausible.length > 0
        ? (PRIOR_WEIGHT * PRIOR_MEAN + plausible.length * median(plausible)) /
          (PRIOR_WEIGHT + plausible.length)
        : PRIOR_MEAN;
    let sigma =
      plausible.length >= 3
        ? clamp(mad(plausible), 1.6, 8.0)
        : PRIOR_STD;

    // 漏记数 k ∈ {0,1,2,3} 的先验概率
    const skipLogPriors = [
      Math.log(0.90),
      Math.log(0.07),
      Math.log(0.02),
      Math.log(0.01)
    ];

    let analyzed = rawIntervals.map((r) => ({ ...r }));

    // 2 轮 EM 迭代更新 (mu, sigma) 和漏记后验
    for (let iter = 0; iter < 2; iter++) {
      const imputed = [];

      analyzed = rawIntervals.map((r) => {
        const d = r.length;
        if (d < MIN_VALID_CYCLE) {
          return {
            ...r,
            skippedCount: 0,
            isLikelySkip: false,
            isTooShort: true,
            effectiveLength: d,
            skipProb: 0,
            reliability: 0.05
          };
        }

        const logPosts = [];
        for (let k = 0; k <= 3; k++) {
          const nCycles = k + 1;
          const expected = nCycles * mu;
          // 多个周期相加，方差随周期数增长
          const sd = Math.sqrt(nCycles) * Math.max(sigma, 1.8);
          // 对极长但不像整数倍的情况保留少量弹性
          const lp = skipLogPriors[k] + normalLogPdf(d, expected, sd);
          logPosts.push(lp);
        }

        // softmax 归一化
        const maxLp = Math.max(...logPosts);
        const exps = logPosts.map((lp) => Math.exp(lp - maxLp));
        const sumE = exps.reduce((a, b) => a + b, 0);
        const probs = exps.map((e) => e / sumE);

        let bestK = 0;
        for (let k = 1; k <= 3; k++) {
          if (probs[k] > probs[bestK]) bestK = k;
        }

        // 只有超过 42 天且确实像漏记时才判定为漏记
        const isLikelySkip = bestK > 0 && d >= Math.max(40, mu * 1.45) && probs[bestK] > 0.55;
        const skippedCount = isLikelySkip ? bestK : 0;
        const effectiveLength = d / (skippedCount + 1);

        // 可靠度：漏记拆分后的单次均长仍带有一定不确定性，降权处理
        const reliability = isLikelySkip
          ? clamp(0.45 / (skippedCount + 0.5), 0.15, 0.45)
          : d > MAX_SINGLE_CYCLE
            ? 0.25
            : 1.0;

        if (!isLikelySkip && d >= 18 && d <= 48) {
          imputed.push(effectiveLength);
        } else if (isLikelySkip) {
          imputed.push(effectiveLength);
        }

        return {
          ...r,
          skippedCount,
          isLikelySkip,
          isTooShort: false,
          effectiveLength: Math.round(effectiveLength * 10) / 10,
          skipProb: Math.round((1 - probs[0]) * 100) / 100,
          reliability
        };
      });

      if (imputed.length > 0) {
        mu =
          (PRIOR_WEIGHT * PRIOR_MEAN + imputed.length * median(imputed)) /
          (PRIOR_WEIGHT + imputed.length);
        if (imputed.length >= 3) {
          sigma = clamp(mad(imputed), 1.5, 8.5);
        }
      }
    }

    return analyzed;
  }

  // ---------------- 三个互补子模型 ----------------

  /**
   * 子模型 1：分层贝叶斯收缩均值（带指数时间衰减）
   */
  function modelEmpiricalBayes(cycles) {
    const valid = cycles.filter((c) => !c.isTooShort);
    if (!valid.length) {
      return { mean: PRIOR_MEAN, variance: PRIOR_STD * PRIOR_STD };
    }

    const decay = 0.91;
    const n = valid.length;
    let wSum = PRIOR_WEIGHT;
    let wxSum = PRIOR_WEIGHT * PRIOR_MEAN;

    for (let i = 0; i < n; i++) {
      const age = n - 1 - i;
      const w = Math.pow(decay, age) * valid[i].reliability;
      wSum += w;
      wxSum += w * valid[i].effectiveLength;
    }

    const mu = wxSum / wSum;

    // 贝叶斯后验方差（逆伽马先验收缩，弱化先验对规律用户的过度拉宽）
    const nu0 = 1.2;
    const var0 = 4.8;
    let sse = 0;
    let effN = 0;
    for (let i = 0; i < n; i++) {
      const w = Math.pow(decay, n - 1 - i) * valid[i].reliability;
      const diff = valid[i].effectiveLength - mu;
      sse += w * diff * diff;
      effN += w;
    }
    const obsVar = (nu0 * var0 + sse) / (nu0 + effN);
    // 加上均值估计自身的不确定度 (predictive variance)
    const predVar = obsVar * (1 + 1 / Math.max(wSum, 1));

    return { mean: mu, variance: clamp(predVar, 1.0, 64.0), obsVar };
  }

  /**
   * 子模型 2：一维 Huber 鲁棒卡尔曼状态空间滤波
   * 自动捕捉周期缓慢漂移，同时抑制单次异常值（熬夜/生病/旅行）
   */
  function modelRobustKalman(cycles) {
    const valid = cycles.filter((c) => !c.isTooShort);
    if (!valid.length) {
      return { mean: PRIOR_MEAN, variance: PRIOR_STD * PRIOR_STD, trend: 0 };
    }

    const lengths = valid.map((c) => c.effectiveLength);
    const robustSpread = lengths.length >= 3 ? mad(lengths) : PRIOR_STD;
    // 过程噪声 Q：允许真实基准周期每周期缓慢漂移
    const Q = clamp(0.32 * robustSpread, 0.35, 2.2);
    // 观测噪声 R：与个体自然波动匹配
    const R = clamp(robustSpread * robustSpread, 1.0, 42.0);
    const huberK = 1.65; // 超过 1.65 个标准差的突变视为潜在异常值，降权吸收

    let x = PRIOR_MEAN;
    let P = PRIOR_STD * PRIOR_STD;
    let prevX = x;

    for (let i = 0; i < valid.length; i++) {
      const c = valid[i];
      const y = c.effectiveLength;
      // 漏记拆分的观测噪声更大
      const rEff = R / clamp(c.reliability, 0.15, 1.0);

      // 预测步
      const xPred = x;
      const pPred = P + Q;

      // 创新与 Huber 鲁棒缩放
      const S = pPred + rEff;
      const innovation = y - xPred;
      const z = Math.abs(innovation) / Math.sqrt(S);
      const psiScale = z > huberK ? huberK / z : 1.0;

      // 卡尔曼增益
      const K = (pPred / S) * psiScale;
      prevX = x;
      x = xPred + K * innovation;
      P = (1 - K) * pPred;
    }

    // 下一周期预测方差 = 状态方差 + 过程噪声 + 观测噪声
    const predVar = P + Q + R;
    return {
      mean: clamp(x, 18, 48),
      variance: clamp(predVar, 1.0, 64.0),
      trend: x - prevX
    };
  }

  /**
   * 子模型 3：加权稳健中位数（抗离群值能力最强）
   */
  function modelWeightedMedian(cycles) {
    const valid = cycles.filter((c) => !c.isTooShort);
    if (!valid.length) {
      return { mean: PRIOR_MEAN, variance: PRIOR_STD * PRIOR_STD };
    }
    const items = [];
    // 加入弱先验锚点
    items.push({ value: PRIOR_MEAN, weight: Math.min(1.5, 2.0 / Math.sqrt(valid.length)) });
    const n = valid.length;
    for (let i = 0; i < n; i++) {
      const age = n - 1 - i;
      const w = Math.pow(0.84, age) * valid[i].reliability;
      items.push({ value: valid[i].effectiveLength, weight: w });
    }
    items.sort((a, b) => a.value - b.value);
    const totalW = items.reduce((s, it) => s + it.weight, 0);
    let acc = 0;
    let wm = PRIOR_MEAN;
    for (const it of items) {
      acc += it.weight;
      if (acc >= totalW / 2) {
        wm = it.value;
        break;
      }
    }
    const spread = valid.length >= 3 ? mad(valid.map((c) => c.effectiveLength), wm) : PRIOR_STD;
    return { mean: wm, variance: clamp(spread * spread, 1.0, 64.0) };
  }

  // ---------------- 核心预测函数 ----------------
  function predictFromCycles(cycles, lastStartDate, refDateStr) {
    const eb = modelEmpiricalBayes(cycles);
    const kf = modelRobustKalman(cycles);
    const wm = modelWeightedMedian(cycles);

    // 前向滚动回测：动态学习 3 个子模型的融合权重
    const valid = cycles.filter((c) => !c.isTooShort);
    let weights = [0.38, 0.37, 0.25]; // 默认先验权重 [EB, Kalman, WeightedMedian]

    if (valid.length >= 3) {
      const errors = [0, 0, 0];
      let wTotal = 0;
      // 最多评估最近 10 个周期，最近误差权重更高
      const startIdx = Math.max(1, valid.length - 10);
      for (let t = startIdx; t < valid.length; t++) {
        const hist = valid.slice(0, t);
        const actual = valid[t].effectiveLength;
        const pEB = modelEmpiricalBayes(hist).mean;
        const pKF = modelRobustKalman(hist).mean;
        const pWM = modelWeightedMedian(hist).mean;
        const recency = Math.pow(0.88, valid.length - 1 - t) * valid[t].reliability;
        errors[0] += recency * Math.abs(actual - pEB);
        errors[1] += recency * Math.abs(actual - pKF);
        errors[2] += recency * Math.abs(actual - pWM);
        wTotal += recency;
      }
      if (wTotal > 0) {
        const maes = errors.map((e) => e / wTotal);
        // Softmax 反比权重（温度 0.6）
        const minM = Math.min(...maes);
        const scores = maes.map((m) => Math.exp(-(m - minM) / 0.6));
        const sumS = scores.reduce((a, b) => a + b, 0);
        weights = scores.map((s) => s / sumS);
      }
    }

    const ensembleMean =
      weights[0] * eb.mean + weights[1] * kf.mean + weights[2] * wm.mean;

    // 混合方差（Law of Total Variance：组内方差 + 子模型间分歧方差）
    const withinVar =
      weights[0] * eb.variance + weights[1] * kf.variance + weights[2] * wm.variance;
    const betweenVar =
      weights[0] * Math.pow(eb.mean - ensembleMean, 2) +
      weights[1] * Math.pow(kf.mean - ensembleMean, 2) +
      weights[2] * Math.pow(wm.mean - ensembleMean, 2);
    const totalVar = clamp(withinVar + betweenVar, 1.0, 64.0);
    const std = Math.sqrt(totalVar);

    // 构建广义泊松离散预测分布
    const basePMF = buildGeneralizedPoissonPMF(ensembleMean, totalVar, 15, 68);
    const predictedLen = Math.round(ensembleMean);
    const low80 = pmfQuantile(basePMF, 0.10);
    const high80 = pmfQuantile(basePMF, 0.90);
    const low50 = pmfQuantile(basePMF, 0.25);
    const high50 = pmfQuantile(basePMF, 0.75);

    const predictedDate = addDays(lastStartDate, predictedLen);
    const window80Start = addDays(lastStartDate, low80);
    const window80End = addDays(lastStartDate, high80);
    const window50Start = addDays(lastStartDate, low50);
    const window50End = addDays(lastStartDate, high50);

    // 在线条件更新（若当前日期已接近或超过预测期且尚未打卡）
    const refStr = refDateStr || todayStr();
    const elapsed = diffDays(lastStartDate, refStr);
    const daysUntilPredicted = diffDays(refStr, predictedDate);
    let isDelayed = false;
    let delayDays = 0;
    let conditionalDate = predictedDate;
    let prob1d = 0, prob3d = 0, prob7d = 0;
    let activePMF = basePMF;

    if (elapsed !== null && elapsed >= 0) {
      if (elapsed >= low80) {
        // 条件截断分布 P(L = d | L > elapsed)
        const truncated = basePMF.filter((item) => item.day > elapsed);
        const remSum = truncated.reduce((s, it) => s + it.prob, 0);
        if (remSum > 1e-4) {
          activePMF = truncated.map((it) => ({ day: it.day, prob: it.prob / remSum }));
        } else {
          // 已经远超常规分布，退化为平滑尾部
          activePMF = [1, 2, 3, 4, 5, 6, 7].map((k, idx) => ({
            day: elapsed + k,
            prob: Math.exp(-idx * 0.35)
          }));
          const s = activePMF.reduce((a, b) => a + b.prob, 0);
          activePMF.forEach((it) => (it.prob /= s));
        }
        if (elapsed >= predictedLen) {
          isDelayed = true;
          delayDays = elapsed - predictedLen;
          const nextMode = pmfMode(activePMF);
          conditionalDate = addDays(lastStartDate, nextMode);
        }
      }

      const targetStart = Math.max(elapsed + 1, 15);
      for (const item of activePMF) {
        if (item.day >= targetStart && item.day <= targetStart) prob1d += item.prob;
        if (item.day >= targetStart && item.day <= targetStart + 2) prob3d += item.prob;
        if (item.day >= targetStart && item.day <= targetStart + 6) prob7d += item.prob;
      }
    }

    return {
      predictedLength: predictedLen,
      predictedLengthExact: Math.round(ensembleMean * 100) / 100,
      std: Math.round(std * 100) / 100,
      predictedDate,
      conditionalDate,
      daysUntilPredicted,
      isDelayed,
      delayDays,
      window50: { start: window50Start, end: window50End, minDays: low50, maxDays: high50 },
      window80: { start: window80Start, end: window80End, minDays: low80, maxDays: high80 },
      probabilities: {
        next1Day: Math.round(prob1d * 100),
        next3Days: Math.round(prob3d * 100),
        next7Days: Math.round(prob7d * 100)
      },
      modelWeights: {
        bayesian: Math.round(weights[0] * 100),
        kalman: Math.round(weights[1] * 100),
        median: Math.round(weights[2] * 100)
      },
      subModels: {
        bayesian: Math.round(eb.mean * 100) / 100,
        kalman: Math.round(kf.mean * 100) / 100,
        median: Math.round(wm.mean * 100) / 100
      },
      trendPerCycle: Math.round(kf.trend * 100) / 100,
      pmf: basePMF
    };
  }

  /**
   * 前向滚动个人回测（Walk-Forward Evaluation）
   * 严格避免数据泄露：预测第 t 次时仅使用 t 之前的历史
   */
  function evaluateHistory(analyzedCycles, normalizedEntries) {
    const validIndices = [];
    for (let i = 0; i < analyzedCycles.length; i++) {
      if (!analyzedCycles[i].isTooShort && !analyzedCycles[i].isLikelySkip) {
        validIndices.push(i);
      }
    }
    if (validIndices.length < 2) return null;

    let absErrSum = 0;
    let sqErrSum = 0;
    let within1 = 0, within2 = 0, within3 = 0, in80 = 0;
    const records = [];

    for (let idx = 1; idx < validIndices.length; idx++) {
      const targetPos = validIndices[idx];
      const hist = analyzedCycles.slice(0, targetPos);
      const target = analyzedCycles[targetPos];
      const lastEntryDate = normalizedEntries[targetPos].startDate;
      const pred = predictFromCycles(hist, lastEntryDate, lastEntryDate);

      const err = pred.predictedLength - target.length;
      const absErr = Math.abs(err);
      absErrSum += absErr;
      sqErrSum += err * err;
      if (absErr <= 1) within1++;
      if (absErr <= 2) within2++;
      if (absErr <= 3) within3++;
      if (target.length >= pred.window80.minDays && target.length <= pred.window80.maxDays) {
        in80++;
      }

      records.push({
        startDate: target.toDate,
        actualLength: target.length,
        predictedLength: pred.predictedLength,
        error: err,
        absError: absErr,
        in80: target.length >= pred.window80.minDays && target.length <= pred.window80.maxDays
      });
    }

    const n = records.length;
    return {
      count: n,
      mae: Math.round((absErrSum / n) * 100) / 100,
      rmse: Math.round(Math.sqrt(sqErrSum / n) * 100) / 100,
      hit1: Math.round((within1 / n) * 100),
      hit2: Math.round((within2 / n) * 100),
      hit3: Math.round((within3 / n) * 100),
      coverage80: Math.round((in80 / n) * 100),
      records
    };
  }

  /**
   * 完整分析入口
   * @param {Array} rawEntries - [{ startDate: 'YYYY-MM-DD', endDate?: 'YYYY-MM-DD', note?: string }]
   * @param {string} [refDateStr] - 可选当前日期 'YYYY-MM-DD'
   */
  function analyze(rawEntries, refDateStr) {
    const entries = normalizeEntries(rawEntries);
    const refStr = refDateStr || todayStr();

    if (entries.length === 0) {
      return {
        hasData: false,
        entries: [],
        cycles: [],
        stats: {
          entryCount: 0,
          cycleCount: 0,
          avgPeriodLength: DEFAULT_PERIOD_LEN,
          regularityLabel: '等待记录',
          regularityScore: null,
          skippedDetected: 0
        },
        prediction: null,
        ovulation: null,
        backtest: null,
        futureForecast: []
      };
    }

    // 计算原始相邻间隔
    const rawIntervals = [];
    for (let i = 1; i < entries.length; i++) {
      const len = Math.round((entries[i].ms - entries[i - 1].ms) / DAY_MS);
      rawIntervals.push({
        index: i,
        fromDate: entries[i - 1].startDate,
        toDate: entries[i].startDate,
        length: len
      });
    }

    // SkipTrack 漏记检测
    const analyzedCycles = detectSkips(rawIntervals);
    const skippedDetected = analyzedCycles.filter((c) => c.isLikelySkip).length;

    // 经期持续天数（分层贝叶斯收缩）
    const pLens = entries.map((e) => e.periodLen).filter((v) => v !== null);
    const avgPeriodLength =
      pLens.length > 0
        ? Math.round(((1.5 * DEFAULT_PERIOD_LEN + pLens.reduce((a, b) => a + b, 0)) / (1.5 + pLens.length)) * 10) / 10
        : DEFAULT_PERIOD_LEN;

    // 规律性评分与文案
    const cleanLengths = analyzedCycles
      .filter((c) => !c.isTooShort)
      .map((c) => c.effectiveLength);
    let regularityLabel = '数据累积中';
    let regularityScore = null;
    if (cleanLengths.length >= 2) {
      const spread = mad(cleanLengths);
      regularityScore = clamp(Math.round(100 - Math.max(0, spread - 0.8) * 14), 20, 99);
      if (spread <= 1.8) regularityLabel = '非常规律';
      else if (spread <= 3.2) regularityLabel = '比较规律';
      else if (spread <= 5.0) regularityLabel = '轻度波动';
      else regularityLabel = '波动较大';
    }

    // 核心预测
    const lastEntry = entries[entries.length - 1];
    const prediction = predictFromCycles(analyzedCycles, lastEntry.startDate, refStr);

    // 未来 3 个周期预测（基于预期基准周期外推，误差随步数增长）
    const futureForecast = [];
    for (let step = 1; step <= 3; step++) {
      const start = addDays(lastEntry.startDate, prediction.predictedLength * step);
      const halfWidth = Math.round(prediction.std * Math.sqrt(step) * 1.28);
      futureForecast.push({
        step,
        predictedDate: start,
        windowStart: addDays(start, -halfWidth),
        windowEnd: addDays(start, halfWidth),
        endDate: addDays(start, Math.max(1, Math.round(avgPeriodLength) - 1))
      });
    }

    // 排卵日/易孕期参考（黄体期典型 14 天）
    const ovulationDate = addDays(prediction.predictedDate, -14);
    const ovulation = {
      ovulationDate,
      fertileStart: addDays(ovulationDate, -5),
      fertileEnd: addDays(ovulationDate, 1)
    };

    // 个人前向回测
    const backtest = evaluateHistory(analyzedCycles, entries);

    // 当前处于周期的第几天
    const currentCycleDay = diffDays(lastEntry.startDate, refStr) + 1;

    return {
      hasData: true,
      refDate: refStr,
      entries,
      cycles: analyzedCycles,
      stats: {
        entryCount: entries.length,
        cycleCount: analyzedCycles.length,
        cleanCycleCount: cleanLengths.length,
        avgCycleLength: prediction.predictedLengthExact,
        minCycle: cleanLengths.length ? Math.min(...cleanLengths) : null,
        maxCycle: cleanLengths.length ? Math.max(...cleanLengths) : null,
        avgPeriodLength,
        regularityLabel,
        regularityScore,
        skippedDetected,
        currentCycleDay
      },
      prediction,
      ovulation,
      backtest,
      futureForecast
    };
  }

  // 暴露几个纯基线算法，供 benchmark.mjs 横向对比验证
  function _baselines() {
    return {
      fixed28: () => 28,
      simpleMean: (cycles) => {
        if (!cycles.length) return PRIOR_MEAN;
        return Math.round(cycles.reduce((a, b) => a + b, 0) / cycles.length);
      },
      wma3: (cycles) => {
        const recent = cycles.slice(-3);
        if (!recent.length) return PRIOR_MEAN;
        const ws = recent.length === 1 ? [1] : recent.length === 2 ? [1, 2] : [1, 2, 3];
        let num = 0, den = 0;
        for (let i = 0; i < recent.length; i++) {
          num += ws[i] * recent[i];
          den += ws[i];
        }
        return Math.round(num / den);
      },
      ewma: (cycles, alpha = 0.35) => {
        if (!cycles.length) return PRIOR_MEAN;
        let s = cycles[0];
        for (let i = 1; i < cycles.length; i++) {
          s = alpha * cycles[i] + (1 - alpha) * s;
        }
        return Math.round(s);
      }
    };
  }

  return {
    analyze,
    addDays,
    diffDays,
    formatDate,
    parseDate,
    todayStr,
    _internal: {
      detectSkips,
      predictFromCycles,
      baselines: _baselines()
    }
  };
});
