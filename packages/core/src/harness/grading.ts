// Adapted from yetone/alma e41fc31 electron/tools/harnessGrading.ts (MIT, LICENSE.alma).
/**
 * Turn the evaluator's JSON report into grades the harness can trust.
 *
 * The verdict is computed here from the contract, never taken from the report:
 * every criterion must be graded exactly once, with a real boolean `passed`
 * and a score that meets its threshold. A missing, duplicated or malformed
 * grade fails its criterion, so an empty report, a skipped criterion or an
 * `overallPassed: true` over a failed grade cannot pass a sprint (Discord: Been).
 */
import type { SprintCriterion, SprintGrade } from './types.js';

export function gradeEvaluation(criteria: SprintCriterion[], report: unknown): { grades: SprintGrade[]; overallPassed: boolean } {
    const reported = (report as { grades?: unknown } | null)?.grades;
    const entries = Array.isArray(reported) ? reported.filter((g): g is Record<string, unknown> => !!g && typeof g === 'object') : [];

    const grades = criteria.map((criterion): SprintGrade => {
        const matches = entries.filter(g => g.criterionId === criterion.id);
        const fail = (feedback: string): SprintGrade => ({ criterionId: criterion.id, passed: false, score: 0, feedback });
        if (matches.length === 0) return fail('验收者漏评了这项标准。');
        if (matches.length > 1) return fail('验收者重复评价了这项标准。');
        const g = matches[0]!;
        const score = typeof g.score === 'number' && Number.isFinite(g.score) && g.score >= 0 && g.score <= 100 ? g.score : null;
        const feedback = typeof g.feedback === 'string' ? g.feedback : '';
        if (typeof g.passed !== 'boolean' || score === null || !feedback.trim()) {
            return { ...fail('验收结果格式、分值或证据无效。' + feedback), score: score ?? 0 };
        }
        return { criterionId: criterion.id, passed: g.passed && score >= criterion.threshold, score, feedback };
    });

    const reportedOverall = (report as { overallPassed?: unknown } | null)?.overallPassed;
    const overallPassed = Array.isArray(reported) && reported.length === criteria.length && entries.length === criteria.length && grades.length > 0 && grades.every(g => g.passed) && reportedOverall === true;
    return { grades, overallPassed };
}
