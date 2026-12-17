
function detectBreakoutRetest(candles, atr, marketKey) {
  const latestIndex = candles.length - 1;
  const latest = candles[latestIndex];
  const levels = getPivotLevels(candles);

  const emptyChecks = {
    breakout: false,
    retestTouch: false,
    heldBeyondLevel: false,
    candleDirection: false,
    candleBody: false,
    candleRatio: false,
    entryDistance: false,
    age: false
  };

  const empty = {
    direction: null,
    detectedDirection: null,
    status: "NO_SETUP",
    level: null,
    levelType: null,
    breakoutTime: null,
    retestTime: latest.datetime,
    age: null,
    distance: null,
    maxDistance: atr ? atr * MAX_ENTRY_DISTANCE_ATR : 0,
    candleCheck: null,
    checks: { ...emptyChecks },
    reason: "لم يتم العثور على اختراق مؤكد حديث",
    key: null
  };

  if (!atr || candles.length < 30) return empty;

  const candidates = [];
  const firstIndex = Math.max(10, latestIndex - MAX_RETEST_AGE);

  for (
    let breakoutIndex = firstIndex;
    breakoutIndex < latestIndex;
    breakoutIndex++
  ) {
    const breakout = candles[breakoutIndex];
    const previous = candles[breakoutIndex - 1];

    const knownLevels = levels.filter(
      level => level.confirmedAt < breakoutIndex
    );

    for (const level of knownLevels) {
      const buffer = atr * 0.05;
      const touchTolerance = atr * 0.15;

      let direction;
      let levelType;
      let brokeLevel;

      if (level.type === "RESISTANCE") {
        direction = "CALL";
        levelType = "المقاومة السابقة التي تم اختراقها";

        brokeLevel =
          previous.close <= level.price + buffer &&
          breakout.close > level.price + buffer;
      } else {
        direction = "PUT";
        levelType = "الدعم السابق الذي تم كسره";

        brokeLevel =
          previous.close >= level.price - buffer &&
          breakout.close < level.price - buffer;
      }

      if (!brokeLevel) continue;

      const age = latestIndex - breakoutIndex;
      const key =
        `${marketKey}:${direction}:${level.price}:${breakout.datetime}`;

      let failedBreakout = false;
      let retestTouch = false;
      let failureTime = null;
      let touchTime = null;

      for (
        let candleIndex = breakoutIndex + 1;
        candleIndex <= latestIndex;
        candleIndex++
      ) {
        const candle = candles[candleIndex];

        if (direction === "CALL") {
          if (candle.close < level.price - buffer) {
            failedBreakout = true;
            failureTime = candle.datetime;
            break;
          }

          const touched =
            candle.low <= level.price + touchTolerance &&
            candle.high >= level.price - touchTolerance;

          if (touched && !retestTouch) {
            retestTouch = true;
            touchTime = candle.datetime;
          }
        } else {
          if (candle.close > level.price + buffer) {
            failedBreakout = true;
            failureTime = candle.datetime;
            break;
          }

          const touched =
            candle.high >= level.price - touchTolerance &&
            candle.low <= level.price + touchTolerance;

          if (touched && !retestTouch) {
            retestTouch = true;
            touchTime = candle.datetime;
          }
        }
      }

      const heldBeyondLevel = direction === "CALL"
        ? latest.close > level.price
        : latest.close < level.price;

      const candleCheck = checkRetestCandle(
        latest,
        direction,
        atr
      );

      const distance = Math.abs(latest.close - level.price);
      const maxDistance = atr * MAX_ENTRY_DISTANCE_ATR;

      const checks = {
        breakout: true,
        retestTouch,
        heldBeyondLevel,
        candleDirection: candleCheck.validDirection,
        candleBody: candleCheck.validBody,
        candleRatio: candleCheck.validRatio,
        entryDistance: distance <= maxDistance,
        age: age >= 1 && age <= MAX_RETEST_AGE
      };

      let status;
      let reason;

      if (failedBreakout) {
        status = "FAILED_BREAKOUT";
        reason = direction === "CALL"
          ? `اختراق صاعد فاشل: عاد السعر وأغلق أسفل المستوى عند ${failureTime}`
          : `اختراق هابط فاشل: عاد السعر وأغلق أعلى المستوى عند ${failureTime}`;
      } else if (!heldBeyondLevel) {
        status = "FAILED_BREAKOUT";
        reason = direction === "CALL"
          ? "فشل الاختراق الصاعد: الإغلاق الأخير عاد أسفل مستوى المقاومة"
          : "فشل الاختراق الهابط: الإغلاق الأخير عاد أعلى مستوى الدعم";
      } else if (!retestTouch && distance > maxDistance) {
        status = "CANCELLED_DISTANCE";
        reason =
          `تم إلغاء محاولة ${direction} لأن السعر ابتعد عن المستوى. ` +
          `المسافة الحالية ${round(distance, 5)} أكبر من الحد المسموح ${round(maxDistance, 5)}.`;
      } else if (!retestTouch) {
        status = "WAITING_FOR_RETEST";
        reason = "اختراق مؤكد، ولم تحدث ملامسة للمستوى بعد؛ ننتظر إعادة الاختبار";
      } else if (
        checks.candleDirection &&
        checks.candleBody &&
        checks.candleRatio &&
        !checks.entryDistance
      ) {
        status = "MISSED_ENTRY";
        reason = "حدثت إعادة الاختبار، لكن السعر ابتعد عن نقطة الدخول";
      } else if (
        checks.retestTouch &&
        checks.heldBeyondLevel &&
        checks.candleDirection &&
        checks.candleBody &&
        checks.candleRatio &&
        checks.entryDistance &&
        checks.age
      ) {
        status = "VALID_RETEST";
        reason = "اختراق وإعادة اختبار مستوفيان للشروط";
      } else {
        status = "RETEST_IN_PROGRESS";
        reason = "حدثت ملامسة للمستوى، لكن شمعة التأكيد لم تستوفِ جميع الشروط";
      }

      if (
        failedBreakout ||
        status === "MISSED_ENTRY" ||
        status === "CANCELLED_DISTANCE"
      ) {
        addToLimitedSet(missedBreakoutKeys, key);
        waitingForFreshBreakout.add(`${marketKey}:${direction}`);
      }

      candidates.push({
        direction: status === "VALID_RETEST" ? direction : null,
        detectedDirection: direction,
        status,
        level: level.price,
        levelType,
        breakoutTime: breakout.datetime,
        retestTime: touchTime || latest.datetime,
        age,
        distance,
        maxDistance,
        candleCheck,
        checks,
        key,
        failureTime,
        reason
      });
    }
  }

  if (!candidates.length) return empty;

  candidates.sort((a, b) => {
    if (a.age !== b.age) return a.age - b.age;
    return a.distance - b.distance;
  });

  // نعتمد أحدث محاولة فقط، ولا نعود إلى محاولة أقدم بعد إلغائها.
  const candidate = candidates[0];

  if (missedBreakoutKeys.has(candidate.key)) {
    return {
      ...empty,
      status: "WAITING_FOR_NEW_BREAKOUT",
      detectedDirection: candidate.detectedDirection,
      level: candidate.level,
      levelType: candidate.levelType,
      breakoutTime: candidate.breakoutTime,
      age: candidate.age,
      distance: candidate.distance,
      maxDistance: candidate.maxDistance,
      key: candidate.key,
      reason: "تم إلغاء أو استهلاك المحاولة السابقة؛ ننتظر اختراقاً جديداً"
    };
  }

  if (candidate.status === "VALID_RETEST") {
    waitingForFreshBreakout.delete(
      `${marketKey}:${candidate.detectedDirection}`
    );
  }

  return candidate;
}
