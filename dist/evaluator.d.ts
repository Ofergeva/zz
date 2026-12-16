import { Program } from "./ast.js";
export declare class CompTimeEvaluator {
    private scope;
    private sourceDir;
    private sourceFile;
    private errors;
    private recursionDepth;
    private iterationCount;
    constructor(sourceDir: string, sourceFile?: string);
    private validatePath;
    private enterRecursion;
    private exitRecursion;
    private checkIteration;
    evaluate(program: Program): string[];
    private evaluateStatements;
    private evaluateStatement;
    private findAndEvaluateCompTimeExprs;
    private evaluateExpression;
    private evaluateBinaryExpr;
    private evaluateUnaryExpr;
    private evaluateFunctionCall;
    private evaluateCtStatement;
    private evaluateBuiltin;
    private evaluateMatch;
    private patternMatches;
    private valuesEqual;
    private valueToString;
    private inferPrimitiveType;
}
