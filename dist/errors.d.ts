export interface SourceLocation {
    line: number;
    column?: number;
    endColumn?: number;
}
/**
 * Format an error message with source context
 * Shows the relevant line(s) of code with a pointer to the error location
 */
export declare function formatError(message: string, source: string, location: SourceLocation): string;
/**
 * Format a simple error without source context
 * Used when source is not available
 */
export declare function formatSimpleError(message: string, line: number, column?: number): string;
/**
 * Create an error class that carries source location
 */
export declare class ZZError extends Error {
    line: number;
    column?: number;
    endColumn?: number;
    constructor(message: string, line: number, column?: number, endColumn?: number);
    format(source: string): string;
}
