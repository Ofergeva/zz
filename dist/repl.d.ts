export declare class ZZRepl {
    private sourceLines;
    private previousJsStatements;
    private vmContext;
    private stdLibDir;
    private rl;
    constructor();
    run(): Promise<void>;
    private processInput;
    private tryCompileAndRun;
    private isComplete;
    private printHelp;
}
