// Recursive Descent Parser for ZZ Language
import { TokenType, Lexer } from "./lexer.js";
import { ZZError } from "./errors.js";
// Single-letter primitive type names, as they appear inside type arguments: Stack<i>, Z(s, i)
const PRIMITIVE_IDENT_TYPES = { s: "string", i: "int", f: "float", b: "bool" };
// Parser security limits
const MAX_PARSER_DEPTH = 500; // Maximum nesting depth for expressions and statements
export class Parser {
    tokens;
    pos = 0;
    enumNames = new Set(); // Track known enum names for type resolution
    structNames = new Set(); // Track known struct names for type resolution
    traitNames = new Set(); // Track known trait names for type resolution
    typeParamNames = new Set(); // Track active type parameters for generic structs/functions
    parseDepth = 0; // Track recursion depth to prevent stack overflow
    constructor(tokens, externalTypes) {
        this.tokens = tokens;
        if (externalTypes?.structNames) {
            externalTypes.structNames.forEach((n) => this.structNames.add(n));
        }
        if (externalTypes?.enumNames) {
            externalTypes.enumNames.forEach((n) => this.enumNames.add(n));
        }
        if (externalTypes?.traitNames) {
            externalTypes.traitNames.forEach((n) => this.traitNames.add(n));
        }
        // Pre-register Spawn as a known struct so Spawn#s = ~> func() works
        this.structNames.add("Spawn");
    }
    // Check and increment parse depth
    enterParse(context) {
        this.parseDepth++;
        if (this.parseDepth > MAX_PARSER_DEPTH) {
            const token = this.peek();
            throw new Error(`Maximum parse depth (${MAX_PARSER_DEPTH}) exceeded at line ${token?.line ?? 1}, column ${token?.column ?? 1}. ` +
                `The code may have too many levels of nesting in ${context}.`);
        }
    }
    // Decrement parse depth
    exitParse() {
        this.parseDepth--;
    }
    parse() {
        // First pass: collect all enum and struct names for type resolution
        this.collectTypeNames();
        const statements = [];
        while (!this.isAtEnd()) {
            this.skipNewlines();
            if (!this.isAtEnd()) {
                statements.push(this.parseStatement());
            }
        }
        return {
            type: "Program",
            statements,
            line: 1,
            column: 1,
        };
    }
    // First pass to collect enum and struct names before parsing
    collectTypeNames() {
        const savedPos = this.pos;
        while (!this.isAtEnd()) {
            const token = this.peek();
            if (token.type === TokenType.ENUM) {
                this.advance(); // consume E
                const nameToken = this.peek();
                if (nameToken.type === TokenType.IDENTIFIER) {
                    this.enumNames.add(nameToken.value);
                }
            }
            else if (token.type === TokenType.STRUCT) {
                this.advance(); // consume S
                const nameToken = this.peek();
                if (nameToken.type === TokenType.IDENTIFIER) {
                    this.structNames.add(nameToken.value);
                }
            }
            else if (token.type === TokenType.TRAIT) {
                this.advance(); // consume ZZ
                const nameToken = this.peek();
                if (nameToken.type === TokenType.IDENTIFIER) {
                    this.traitNames.add(nameToken.value);
                }
            }
            this.advance();
        }
        this.pos = savedPos; // Reset position for actual parsing
    }
    parseStatement() {
        this.enterParse("statement");
        try {
            return this.parseStatementInner();
        }
        finally {
            this.exitParse();
        }
    }
    parseStatementInner() {
        const token = this.peek();
        // Import statement: <- { name } = "./path" or <- name = "./path"
        // Unsafe import: <-! { name } = "npm-package"
        if (token.type === TokenType.IMPORT || token.type === TokenType.IMPORT_UNSAFE) {
            return this.parseImportStatement();
        }
        // Export: -> before function or variable declaration
        if (token.type === TokenType.EXPORT) {
            return this.parseExportedDeclaration();
        }
        // Typed declaration: <Type>#name = ..., <Type>~name = ..., or <Type> Z name(...)
        const declKind = this.typedDeclarationKind(0);
        if (declKind === "variable") {
            return this.parseVariableDeclaration();
        }
        if (declKind === "function") {
            return this.parseFunctionDeclaration();
        }
        // Function declaration without return type (void): Z funcName(...)
        if (token.type === TokenType.FUNC && this.peekNext()?.type === TokenType.IDENTIFIER) {
            return this.parseFunctionDeclaration();
        }
        // Enum declaration: E EnumName Variant1 Variant2 ... ;
        if (token.type === TokenType.ENUM) {
            return this.parseEnumDeclaration();
        }
        // Struct declaration: S StructName ... ;
        if (token.type === TokenType.STRUCT) {
            return this.parseStructDeclaration();
        }
        // Trait declaration: ZZ TraitName ... ;
        if (token.type === TokenType.TRAIT) {
            return this.parseTraitDeclaration();
        }
        // Generic function declaration: <T> ReturnType Z funcName(...) or <T> Z funcName(...)
        if (token.type === TokenType.LT && this.isGenericFunctionStart()) {
            return this.parseFunctionDeclaration();
        }
        // Print statement: print(expr)
        if (token.type === TokenType.PRINT) {
            return this.parsePrintStatement();
        }
        // Error statement: error(expr)
        if (token.type === TokenType.ERROR) {
            return this.parseErrorStatement();
        }
        // Throw statement: >X(expr)
        if (token.type === TokenType.THROW) {
            return this.parseThrowStatement();
        }
        // While statement: @(condition) ... ;
        if (token.type === TokenType.WHILE) {
            return this.parseWhileStatement();
        }
        // If statement: ?(condition) ... ; OR Try statement: ? ... :(e) ... ;
        if (token.type === TokenType.IF) {
            // Look ahead to see if there's a ( immediately after ?
            if (this.peekNext()?.type === TokenType.LPAREN) {
                return this.flattenIf(this.parseIfStatement());
            }
            else {
                // No parenthesis = try statement
                return this.parseTryStatement();
            }
        }
        // Match expression: ??(value) | pattern => body ;
        if (token.type === TokenType.MATCH) {
            return this.parseMatchExpression();
        }
        // Assignment: name = value
        if (token.type === TokenType.IDENTIFIER && this.peekNext()?.type === TokenType.EQUALS) {
            return this.parseAssignment();
        }
        // Increment/Decrement: name++ or name--
        if (token.type === TokenType.IDENTIFIER &&
            (this.peekNext()?.type === TokenType.PLUS_PLUS || this.peekNext()?.type === TokenType.MINUS_MINUS)) {
            return this.parseIncrementStatement();
        }
        // Compound assignment: name += value, name -= value, etc.
        if (token.type === TokenType.IDENTIFIER && this.isCompoundAssignmentToken(this.peekNext()?.type)) {
            return this.parseCompoundAssignment();
        }
        // Index assignment: arr[0] = value OR Field assignment: obj.field = value
        if (token.type === TokenType.IDENTIFIER &&
            (this.peekNext()?.type === TokenType.LBRACKET || this.peekNext()?.type === TokenType.DOT)) {
            return this.parseAccessAssignmentOrExpression();
        }
        // Expression statement (e.g., function call)
        if (token.type === TokenType.IDENTIFIER && this.peekNext()?.type === TokenType.LPAREN) {
            return this.parseExpressionStatement();
        }
        // Expression statement with dot (e.g., arr.push(x))
        if (token.type === TokenType.IDENTIFIER && this.peekNext()?.type === TokenType.DOT) {
            return this.parseExpressionStatement();
        }
        // Break statement: >!
        if (token.type === TokenType.BREAK) {
            this.advance();
            this.expectEndOfStatement();
            return {
                type: "BreakStatement",
                line: token.line,
                column: token.column,
            };
        }
        // Continue statement: >>
        if (token.type === TokenType.CONTINUE) {
            this.advance();
            this.expectEndOfStatement();
            return {
                type: "ContinueStatement",
                line: token.line,
                column: token.column,
            };
        }
        // Spawn expression: ~> functionCall()
        if (token.type === TokenType.SPAWN) {
            return this.parseSpawnStatement();
        }
        // Raw JavaScript injection: $js { ... }
        if (token.type === TokenType.JS_BLOCK) {
            this.advance();
            this.skipNewlines();
            return {
                type: "JSBlockStatement",
                code: token.value,
                line: token.line,
                column: token.column,
            };
        }
        // Compile-time function declaration: $Z name(params) body;
        if (token.type === TokenType.COMPTIME_FUNC) {
            return this.parseCompTimeFunctionDeclaration();
        }
        throw new ZZError(`Unexpected token '${token.value}'`, token.line, token.column);
    }
    // Parse import statement: <- { name, alias=original } = "./path" or <- namespace = "./path"
    // Also handles unsafe imports: <-! { name } = "npm-package"
    parseImportStatement() {
        const importToken = this.advance(); // consume <- or <-!
        const isUnsafe = importToken.type === TokenType.IMPORT_UNSAFE;
        let specifiers = [];
        let namespace;
        // Check if it's a destructured import { ... } or namespace import
        if (this.peek().type === TokenType.LBRACE) {
            // Destructured import: <- { add, sub, plus=add } = "./path"
            this.advance(); // consume {
            while (this.peek().type !== TokenType.RBRACE) {
                const firstToken = this.expect([TokenType.IDENTIFIER]);
                if (this.peek().type === TokenType.EQUALS) {
                    // Aliased import: alias=original
                    this.advance(); // consume =
                    const originalToken = this.expect([TokenType.IDENTIFIER]);
                    specifiers.push({ name: originalToken.value, alias: firstToken.value });
                }
                else {
                    // Simple import: name
                    specifiers.push({ name: firstToken.value });
                }
                // Optional comma
                if (this.peek().type === TokenType.COMMA) {
                    this.advance();
                }
            }
            this.expect([TokenType.RBRACE]); // consume }
        }
        else if (this.peek().type === TokenType.IDENTIFIER) {
            // Namespace import: <- utils = "./path"
            const namespaceToken = this.advance();
            namespace = namespaceToken.value;
        }
        else {
            throw new ZZError(`Expected { or identifier after <-`, importToken.line, importToken.column);
        }
        // Expect = "path" or = std/module or = pkg/module
        this.expect([TokenType.EQUALS]);
        let source;
        let importKind = "relative";
        if (this.peek().type === TokenType.STRING_LITERAL) {
            // Quoted path: <- { x } = "./path"
            source = this.advance().value;
        }
        else if (this.peek().type === TokenType.IDENTIFIER) {
            // Unquoted module path: <- { x } = std/string or <- { x } = pkg/name
            const parts = [this.advance().value];
            while (this.peek().type === TokenType.SLASH) {
                this.advance(); // consume /
                parts.push(this.expect([TokenType.IDENTIFIER]).value);
            }
            source = parts.join("/");
            if (source.startsWith("std/")) {
                importKind = "std";
            }
            else if (source.startsWith("pkg/")) {
                importKind = "pkg";
            }
            else {
                throw new ZZError(`Unknown unquoted import prefix in "${source}". Use std/ or pkg/ prefix, or quote the path.`, importToken.line, importToken.column);
            }
        }
        else {
            throw new ZZError(`Expected string path or module name after = in import`, importToken.line, importToken.column);
        }
        this.expectEndOfStatement();
        return {
            type: "ImportStatement",
            specifiers,
            namespace,
            source,
            importKind,
            isUnsafe,
            line: importToken.line,
            column: importToken.column,
        };
    }
    // Parse exported declaration: -> before function, variable, enum, struct, or trait
    parseExportedDeclaration() {
        const exportToken = this.advance(); // consume ->
        const nextToken = this.peek();
        if (nextToken.type === TokenType.ENUM) {
            return this.parseEnumDeclaration(true);
        }
        if (nextToken.type === TokenType.STRUCT) {
            return this.parseStructDeclaration(true);
        }
        if (nextToken.type === TokenType.TRAIT) {
            return this.parseTraitDeclaration(true);
        }
        // Generic function: -><T> R Z name(...)
        if (nextToken.type === TokenType.LT) {
            return this.parseFunctionDeclaration(true);
        }
        // Void function: ->Z name(...)
        if (nextToken.type === TokenType.FUNC && this.peekNext()?.type === TokenType.IDENTIFIER) {
            return this.parseFunctionDeclaration(true);
        }
        const declKind = this.typedDeclarationKind(0);
        if (declKind === "variable") {
            return this.parseVariableDeclaration(true);
        }
        if (declKind === "function") {
            return this.parseFunctionDeclaration(true);
        }
        throw new ZZError(`Expected variable or function declaration after ->`, exportToken.line, exportToken.column);
    }
    // Parse a typed variable declaration: <Type>#name = value or <Type>~name = value
    parseVariableDeclaration(exported = false) {
        const startToken = this.peek();
        const dataType = this.parseType();
        const mutabilityToken = this.expect([TokenType.IMMUTABLE, TokenType.MUTABLE]);
        const mutability = mutabilityToken.type === TokenType.IMMUTABLE ? "immutable" : "mutable";
        const nameToken = this.expect([TokenType.IDENTIFIER]);
        const name = nameToken.value;
        this.expect([TokenType.EQUALS]);
        this.skipNewlines();
        const value = this.parseExpression();
        this.expectEndOfStatement();
        return {
            type: "VariableDeclaration",
            dataType,
            mutability,
            name,
            value,
            exported,
            line: startToken.line,
            column: startToken.column,
        };
    }
    parseAssignment() {
        const nameToken = this.advance();
        const name = nameToken.value;
        this.expect([TokenType.EQUALS]);
        const value = this.parseExpression();
        this.expectEndOfStatement();
        return {
            type: "Assignment",
            name,
            value,
            line: nameToken.line,
            column: nameToken.column,
        };
    }
    parseIncrementStatement() {
        const nameToken = this.advance();
        const name = nameToken.value;
        const operatorToken = this.advance(); // consume ++ or --
        const operator = operatorToken.value;
        this.expectEndOfStatement();
        return {
            type: "IncrementStatement",
            name,
            operator,
            line: nameToken.line,
            column: nameToken.column,
        };
    }
    parseCompoundAssignment() {
        const nameToken = this.advance();
        const name = nameToken.value;
        const operatorToken = this.advance(); // consume +=, -=, etc.
        const operator = operatorToken.value;
        const value = this.parseExpression();
        this.expectEndOfStatement();
        return {
            type: "CompoundAssignment",
            name,
            operator,
            value,
            line: nameToken.line,
            column: nameToken.column,
        };
    }
    isCompoundAssignmentToken(type) {
        if (!type)
            return false;
        return [
            TokenType.PLUS_EQUALS,
            TokenType.MINUS_EQUALS,
            TokenType.STAR_EQUALS,
            TokenType.SLASH_EQUALS,
            TokenType.PERCENT_EQUALS,
            TokenType.STAR_STAR_EQUALS,
        ].includes(type);
    }
    parseAccessAssignmentOrExpression() {
        const startToken = this.peek();
        // Parse the expression (which will include index access or member access)
        const expr = this.parseExpression();
        // Check if this is an assignment
        if (this.peek().type === TokenType.EQUALS) {
            // This is an index assignment: arr[0] = value
            if (expr.type === "IndexAccess") {
                this.advance(); // consume =
                const value = this.parseExpression();
                this.expectEndOfStatement();
                return {
                    type: "IndexAssignment",
                    array: expr.array,
                    index: expr.index,
                    value,
                    line: startToken.line,
                    column: startToken.column,
                };
            }
            // This is a field assignment: obj.field = value
            if (expr.type === "MemberExpression") {
                this.advance(); // consume =
                const value = this.parseExpression();
                this.expectEndOfStatement();
                return {
                    type: "FieldAssignment",
                    object: expr.object,
                    field: expr.property,
                    value,
                    line: startToken.line,
                    column: startToken.column,
                };
            }
            throw new Error(`Expected index or field access for assignment at line ${startToken.line}`);
        }
        // Otherwise it's an expression statement
        this.expectEndOfStatement();
        return {
            type: "ExpressionStatement",
            expression: expr,
            line: startToken.line,
            column: startToken.column,
        };
    }
    parsePrintStatement() {
        const printToken = this.advance();
        this.expect([TokenType.LPAREN]);
        const expression = this.parseExpression();
        this.expect([TokenType.RPAREN]);
        this.expectEndOfStatement();
        return {
            type: "PrintStatement",
            expression,
            line: printToken.line,
            column: printToken.column,
        };
    }
    parseErrorStatement() {
        const errorToken = this.advance();
        this.expect([TokenType.LPAREN]);
        const expression = this.parseExpression();
        this.expect([TokenType.RPAREN]);
        this.expectEndOfStatement();
        return {
            type: "ErrorStatement",
            expression,
            line: errorToken.line,
            column: errorToken.column,
        };
    }
    parseThrowStatement() {
        const throwToken = this.advance(); // consume >X
        this.expect([TokenType.LPAREN]);
        const expression = this.parseExpression();
        this.expect([TokenType.RPAREN]);
        this.expectEndOfStatement();
        return {
            type: "ThrowStatement",
            expression,
            line: throwToken.line,
            column: throwToken.column,
        };
    }
    parseWhileStatement() {
        const loopToken = this.advance(); // consume @
        this.expect([TokenType.LPAREN]);
        // Check if this is a for loop: @(identifier#range) or @(i#range) where i could be TYPE_INT
        // Look ahead: (IDENTIFIER or TYPE token) followed by # (IMMUTABLE)
        const currentToken = this.peek();
        const isForLoopVar = (currentToken.type === TokenType.IDENTIFIER || this.isTypeToken(currentToken.type)) &&
            this.peekNext()?.type === TokenType.IMMUTABLE;
        if (isForLoopVar) {
            return this.parseForLoop(loopToken);
        }
        // Otherwise it's a while loop
        const condition = this.parseExpression();
        this.expect([TokenType.RPAREN]);
        this.skipNewlines();
        const body = this.parseBlock();
        return {
            type: "WhileStatement",
            condition,
            body,
            line: loopToken.line,
            column: loopToken.column,
        };
    }
    parseForLoop(loopToken) {
        // Already consumed @ and (, now at identifier (or type token used as variable name)
        const varToken = this.advance(); // consume identifier/type
        const variable = varToken.value;
        this.expect([TokenType.IMMUTABLE]); // consume #
        // Parse the first expression after #
        const firstExpr = this.parseAdditive();
        if (this.peek().type === TokenType.DOT_DOT) {
            // Range loop: @(i#1..5)
            this.advance(); // consume ..
            const end = this.parseAdditive();
            this.expect([TokenType.RPAREN]);
            this.skipNewlines();
            const body = this.parseBlock();
            return {
                type: "ForStatement",
                variable,
                start: firstExpr,
                end,
                body,
                line: loopToken.line,
                column: loopToken.column,
            };
        }
        else {
            // For-each loop: @(person#people)
            this.expect([TokenType.RPAREN]);
            this.skipNewlines();
            const body = this.parseBlock();
            return {
                type: "ForEachStatement",
                variable,
                iterable: firstExpr,
                body,
                line: loopToken.line,
                column: loopToken.column,
            };
        }
    }
    // If statement: ?(cond) ... :?(cond) ... : ... ;
    // Each branch may end with a bare expression; when every branch (including an else) does,
    // the if can be used as a value (see ifToMatchExpression).
    parseIfStatement(asExpression = false) {
        const ifToken = this.advance(); // consume ?
        this.expect([TokenType.LPAREN]);
        const condition = this.parseExpression();
        this.expect([TokenType.RPAREN]);
        this.skipNewlines();
        const isBranchEnd = () => this.peek().type === TokenType.SEMICOLON || this.peek().type === TokenType.ELSE_IF || this.peek().type === TokenType.ELSE;
        const first = this.parseBodyItems(isBranchEnd);
        const ifBranch = { condition, body: first.body, resultExpression: first.result ?? undefined };
        const elseIfBranches = [];
        let elseBranch = null;
        let elseResult;
        while (this.peek().type === TokenType.ELSE_IF) {
            this.advance(); // consume :?
            this.expect([TokenType.LPAREN]);
            const elseIfCondition = this.parseExpression();
            this.expect([TokenType.RPAREN]);
            this.skipNewlines();
            const items = this.parseBodyItems(isBranchEnd);
            elseIfBranches.push({ condition: elseIfCondition, body: items.body, resultExpression: items.result ?? undefined });
        }
        if (this.peek().type === TokenType.ELSE) {
            this.advance(); // consume :
            this.skipNewlines();
            const items = this.parseBodyItems(() => this.peek().type === TokenType.SEMICOLON);
            elseBranch = items.body;
            elseResult = items.result ?? undefined;
        }
        this.expect([TokenType.SEMICOLON]);
        if (!asExpression) {
            this.skipNewlines();
        }
        return {
            type: "IfStatement",
            ifBranch,
            elseIfBranches,
            elseBranch,
            elseResult,
            line: ifToken.line,
            column: ifToken.column,
        };
    }
    // An if whose every branch (including a required else) ends with a value becomes a match
    // expression: ??(true) | _ & cond1 => v1 | _ & cond2 => v2 | _ => v3 ;
    // Returns null when the if can't produce a value.
    ifToMatchExpression(stmt) {
        const branches = [stmt.ifBranch, ...stmt.elseIfBranches];
        if (stmt.elseBranch === null || stmt.elseResult === undefined)
            return null;
        if (branches.some((b) => b.resultExpression === undefined))
            return null;
        const arms = branches.map((b) => ({
            pattern: { kind: "wildcard" },
            guard: b.condition,
            body: b.body,
            resultExpression: b.resultExpression,
            line: stmt.line,
            column: stmt.column,
        }));
        arms.push({
            pattern: { kind: "wildcard" },
            body: stmt.elseBranch,
            resultExpression: stmt.elseResult,
            line: stmt.line,
            column: stmt.column,
        });
        const match = {
            type: "MatchExpression",
            value: { type: "BoolLiteral", value: true, line: stmt.line, column: stmt.column },
            arms,
            fromIf: true,
            line: stmt.line,
            column: stmt.column,
        };
        // Keep the original statement so it can be emitted as a plain if when no value is needed
        match.ifStatement = stmt;
        return match;
    }
    // An if used as a statement: each branch's trailing value is just its last statement
    flattenIf(stmt) {
        const flatten = (body, result) => result ? [...body, this.resultToStatement(result)] : body;
        return {
            ...stmt,
            ifBranch: { condition: stmt.ifBranch.condition, body: flatten(stmt.ifBranch.body, stmt.ifBranch.resultExpression) },
            elseIfBranches: stmt.elseIfBranches.map((b) => ({ condition: b.condition, body: flatten(b.body, b.resultExpression) })),
            elseBranch: stmt.elseBranch ? flatten(stmt.elseBranch, stmt.elseResult) : null,
            elseResult: undefined,
        };
    }
    // Turn a block's trailing value back into a statement (when the block's value is unused)
    resultToStatement(expr) {
        if (expr.type === "MatchExpression" && expr.ifStatement) {
            return this.flattenIf(expr.ifStatement);
        }
        return {
            type: "ExpressionStatement",
            expression: expr,
            line: expr.line,
            column: expr.column,
        };
    }
    // Parse the items of a block until isEnd() is true. The last item may be a bare expression,
    // returned as `result` (the block's value); earlier bare expressions become statements.
    // Also handles index/field assignment (a[i] = v, a.b = v) anywhere in a block.
    parseBodyItems(isEnd) {
        const body = [];
        let result = null;
        while (!this.isAtEnd()) {
            this.skipNewlines();
            if (this.isAtEnd() || isEnd())
                break;
            if (result) {
                body.push(this.resultToStatement(result));
                result = null;
            }
            const token = this.peek();
            if (token.type === TokenType.IF && this.peekNext()?.type === TokenType.LPAREN) {
                const ifStmt = this.parseIfStatement();
                const asValue = isEnd() ? this.ifToMatchExpression(ifStmt) : null;
                if (asValue) {
                    result = asValue;
                }
                else {
                    body.push(this.flattenIf(ifStmt));
                }
                continue;
            }
            if (this.looksLikeStatement()) {
                body.push(this.parseStatement());
                continue;
            }
            const expr = this.parseExpression();
            // Index / field assignment: arr[0] = value, obj.field = value
            if (this.peek().type === TokenType.EQUALS && (expr.type === "IndexAccess" || expr.type === "MemberExpression")) {
                this.advance(); // consume =
                this.skipNewlines();
                const value = this.parseExpression();
                this.expectEndOfStatement();
                if (expr.type === "IndexAccess") {
                    body.push({
                        type: "IndexAssignment",
                        array: expr.array,
                        index: expr.index,
                        value,
                        line: token.line,
                        column: token.column,
                    });
                }
                else {
                    body.push({
                        type: "FieldAssignment",
                        object: expr.object,
                        field: expr.property,
                        value,
                        line: token.line,
                        column: token.column,
                    });
                }
                continue;
            }
            if (!isEnd() && this.peek().type !== TokenType.NEWLINE && !this.isAtEnd()) {
                throw new ZZError(`Expected end of statement`, this.peek().line, this.peek().column);
            }
            result = expr; // tentatively this block's value
        }
        return { body, result };
    }
    // Does the current token start a statement (rather than an expression)?
    looksLikeStatement() {
        const token = this.peek();
        const nextType = this.peekNext()?.type;
        switch (token.type) {
            case TokenType.PRINT:
            case TokenType.ERROR:
            case TokenType.WHILE:
            case TokenType.IF:
            case TokenType.FUNC:
            case TokenType.THROW:
            case TokenType.BREAK:
            case TokenType.CONTINUE:
            case TokenType.SPAWN:
            case TokenType.JS_BLOCK:
            case TokenType.ENUM:
            case TokenType.STRUCT:
            case TokenType.TRAIT:
            case TokenType.IMPORT:
            case TokenType.IMPORT_UNSAFE:
            case TokenType.EXPORT:
            case TokenType.COMPTIME_FUNC:
                return true;
        }
        if (token.type === TokenType.LT && this.isGenericFunctionStart())
            return true;
        if (this.typedDeclarationKind(0) !== null)
            return true;
        if (token.type === TokenType.IDENTIFIER) {
            if (nextType === TokenType.EQUALS ||
                nextType === TokenType.PLUS_PLUS ||
                nextType === TokenType.MINUS_MINUS ||
                this.isCompoundAssignmentToken(nextType)) {
                return true;
            }
        }
        return false;
    }
    parseTryStatement() {
        const tryToken = this.advance(); // consume ?
        this.skipNewlines();
        // Parse try body until we hit :( (catch)
        const tryBody = [];
        while (!(this.peek().type === TokenType.ELSE && this.peekNext()?.type === TokenType.LPAREN) &&
            this.peek().type !== TokenType.SEMICOLON &&
            !this.isAtEnd()) {
            this.skipNewlines();
            if ((this.peek().type === TokenType.ELSE && this.peekNext()?.type === TokenType.LPAREN) ||
                this.peek().type === TokenType.SEMICOLON)
                break;
            tryBody.push(this.parseStatement());
        }
        // Expect :( for catch
        this.expect([TokenType.ELSE]); // consume :
        this.expect([TokenType.LPAREN]); // consume (
        // Get the catch variable name
        const catchVarToken = this.expect([TokenType.IDENTIFIER]);
        const catchVariable = catchVarToken.value;
        this.expect([TokenType.RPAREN]); // consume )
        this.skipNewlines();
        // Parse catch body until ;
        const catchBody = this.parseBlock();
        return {
            type: "TryStatement",
            tryBody,
            catchVariable,
            catchBody,
            line: tryToken.line,
            column: tryToken.column,
        };
    }
    parseMatchExpression(asExpression = false) {
        const matchToken = this.advance(); // consume ??
        this.expect([TokenType.LPAREN]);
        const value = this.parseExpression();
        this.expect([TokenType.RPAREN]);
        this.skipNewlines();
        const arms = [];
        while (this.peek().type === TokenType.PIPE) {
            arms.push(this.parseMatchArm());
            this.skipNewlines();
        }
        this.expect([TokenType.SEMICOLON]);
        if (!asExpression) {
            this.skipNewlines();
        }
        return {
            type: "MatchExpression",
            value,
            arms,
            line: matchToken.line,
            column: matchToken.column,
        };
    }
    parseMatchArm() {
        const pipeToken = this.advance(); // consume |
        this.skipNewlines();
        const pattern = this.parsePattern();
        // Check for guard: & condition
        let guard;
        if (this.peek().type === TokenType.AMPERSAND) {
            this.advance(); // consume &
            guard = this.parseExpression();
        }
        this.expect([TokenType.FAT_ARROW]);
        this.skipNewlines();
        // Parse body until next | or ;
        const items = this.parseBodyItems(() => this.peek().type === TokenType.PIPE || this.peek().type === TokenType.SEMICOLON);
        return {
            pattern,
            guard,
            body: items.body,
            resultExpression: items.result ?? undefined,
            line: pipeToken.line,
            column: pipeToken.column,
        };
    }
    parseSpawnExpression() {
        const spawnToken = this.advance(); // consume ~>
        const nameToken = this.expect([TokenType.IDENTIFIER]);
        const call = {
            type: "FunctionCall",
            name: nameToken.value,
            arguments: this.parseCallArguments(),
            line: nameToken.line,
            column: nameToken.column,
        };
        let expr = {
            type: "SpawnExpression",
            call,
            line: spawnToken.line,
            column: spawnToken.column,
        };
        // Handle method chaining: ~> func().onError(handler)
        while (this.peek().type === TokenType.DOT) {
            this.advance(); // consume .
            const methodToken = this.expect([TokenType.IDENTIFIER]);
            const methodArgs = this.parseCallArguments().map((a) => a.value);
            expr = {
                type: "MethodCall",
                object: expr,
                method: methodToken.value,
                arguments: methodArgs,
                line: methodToken.line,
                column: methodToken.column,
            };
        }
        return expr;
    }
    parsePattern() {
        const token = this.peek();
        // Wildcard: _
        if (token.type === TokenType.NULL) {
            this.advance();
            return { kind: "wildcard" };
        }
        // Literal: 42, "hello", true
        if (token.type === TokenType.NUMBER_LITERAL) {
            return { kind: "literal", value: this.parseNumberLiteral() };
        }
        if (token.type === TokenType.STRING_LITERAL) {
            return { kind: "literal", value: this.parseStringLiteral() };
        }
        if (token.type === TokenType.BOOL_LITERAL) {
            return { kind: "literal", value: this.parseBoolLiteral() };
        }
        // Tuple pattern: (x, y, z)
        if (token.type === TokenType.LPAREN) {
            return this.parseTuplePattern();
        }
        // J pattern: { key: binding, key2: value }
        if (token.type === TokenType.LBRACE) {
            return this.parseJPattern();
        }
        // Identifier-based patterns
        if (token.type === TokenType.IDENTIFIER) {
            // Enum pattern: Color.Red, or with payload: Msg.SetName(name)
            if (this.enumNames.has(token.value)) {
                this.advance(); // consume enum name
                this.expect([TokenType.DOT]);
                const variantToken = this.expect([TokenType.IDENTIFIER]);
                const enumPattern = {
                    kind: "enum",
                    enumName: token.value,
                    variant: variantToken.value,
                };
                if (this.peek().type === TokenType.LPAREN) {
                    this.advance(); // consume (
                    const fields = [];
                    while (this.peek().type !== TokenType.RPAREN) {
                        fields.push(this.parsePatternField());
                        if (this.peek().type === TokenType.COMMA) {
                            this.advance();
                        }
                    }
                    this.expect([TokenType.RPAREN]);
                    enumPattern.fields = fields;
                }
                return enumPattern;
            }
            // Struct pattern: Point(x, y)
            if (this.structNames.has(token.value)) {
                return this.parseStructPattern();
            }
            // Binding pattern: variable name
            this.advance();
            return { kind: "binding", name: token.value };
        }
        throw new Error(`Unexpected pattern at line ${token.line}, column ${token.column}`);
    }
    parseStructPattern() {
        const structNameToken = this.advance();
        const structName = structNameToken.value;
        this.expect([TokenType.LPAREN]);
        const fields = [];
        while (this.peek().type !== TokenType.RPAREN) {
            fields.push(this.parsePatternField());
            if (this.peek().type === TokenType.COMMA) {
                this.advance();
            }
        }
        this.expect([TokenType.RPAREN]);
        return {
            kind: "struct",
            structName,
            fields,
        };
    }
    parseTuplePattern() {
        this.advance(); // consume (
        const elements = [];
        while (this.peek().type !== TokenType.RPAREN) {
            elements.push(this.parsePatternField());
            if (this.peek().type === TokenType.COMMA) {
                this.advance();
            }
        }
        this.expect([TokenType.RPAREN]);
        return {
            kind: "tuple",
            elements,
        };
    }
    parsePatternField() {
        const token = this.peek();
        // Wildcard in field position: _
        if (token.type === TokenType.NULL) {
            this.advance();
            return { pattern: { kind: "wildcard" } };
        }
        // Literal in field position: 42, "hello", true
        if (token.type === TokenType.NUMBER_LITERAL) {
            return { pattern: { kind: "literal", value: this.parseNumberLiteral() } };
        }
        if (token.type === TokenType.STRING_LITERAL) {
            return { pattern: { kind: "literal", value: this.parseStringLiteral() } };
        }
        if (token.type === TokenType.BOOL_LITERAL) {
            return { pattern: { kind: "literal", value: this.parseBoolLiteral() } };
        }
        // Nested enum or struct pattern: Option.Some(Color.Red), Pair(Point(0, y), _)
        if (token.type === TokenType.IDENTIFIER && (this.enumNames.has(token.value) || this.structNames.has(token.value))) {
            return { pattern: this.parsePattern() };
        }
        // Binding: variable name
        if (token.type === TokenType.IDENTIFIER) {
            this.advance();
            return { binding: token.value };
        }
        throw new ZZError(`Expected pattern field`, token.line, token.column);
    }
    parseJLiteral() {
        const token = this.advance(); // consume {
        this.skipNewlines();
        const fields = [];
        while (this.peek().type !== TokenType.RBRACE) {
            const keyToken = this.expect([TokenType.IDENTIFIER, TokenType.STRING_LITERAL, TokenType.NUMBER_LITERAL]); // name, "any string", or a number (for {i: V} maps)
            this.expect([TokenType.ELSE]); // : lexes as ELSE token
            // Skip newlines before value (for multi-line formatting)
            this.skipNewlines();
            const value = this.parseExpression();
            fields.push({ key: keyToken.value, value });
            // Skip newlines after value
            this.skipNewlines();
            // Optional comma between fields
            if (this.peek().type === TokenType.COMMA) {
                this.advance();
                this.skipNewlines();
            }
        }
        this.expect([TokenType.RBRACE]); // consume }
        return {
            type: "JLiteral",
            fields,
            line: token.line,
            column: token.column,
        };
    }
    parseJPattern() {
        this.advance(); // consume {
        this.skipNewlines();
        const fields = [];
        while (this.peek().type !== TokenType.RBRACE) {
            const keyToken = this.expect([TokenType.IDENTIFIER]);
            this.expect([TokenType.ELSE]); // : lexes as ELSE token
            const valueToken = this.peek();
            if (valueToken.type === TokenType.NULL) {
                this.advance();
                fields.push({ key: keyToken.value, pattern: { kind: "wildcard" } });
            }
            else if (valueToken.type === TokenType.NUMBER_LITERAL) {
                fields.push({ key: keyToken.value, pattern: { kind: "literal", value: this.parseNumberLiteral() } });
            }
            else if (valueToken.type === TokenType.STRING_LITERAL) {
                fields.push({ key: keyToken.value, pattern: { kind: "literal", value: this.parseStringLiteral() } });
            }
            else if (valueToken.type === TokenType.BOOL_LITERAL) {
                fields.push({ key: keyToken.value, pattern: { kind: "literal", value: this.parseBoolLiteral() } });
            }
            else if (valueToken.type === TokenType.LBRACE) {
                // Nested J pattern
                fields.push({ key: keyToken.value, pattern: this.parseJPattern() });
            }
            else if (valueToken.type === TokenType.IDENTIFIER) {
                this.advance();
                fields.push({ key: keyToken.value, binding: valueToken.value });
            }
            else {
                throw new Error(`Expected pattern value for J field '${keyToken.value}' at line ${valueToken.line}`);
            }
            if (this.peek().type === TokenType.COMMA) {
                this.advance();
            }
            this.skipNewlines();
        }
        this.expect([TokenType.RBRACE]);
        return {
            kind: "j",
            fields,
        };
    }
    // Enum declaration. Variants may carry values and the enum may be generic:
    //   E Color Red Green Blue ;
    //   E Msg Inc SetName(s) Move(i, i) ;
    //   E Option<T> Some(T) None ;
    parseEnumDeclaration(exported = false) {
        const enumToken = this.advance(); // consume E
        const nameToken = this.expect([TokenType.IDENTIFIER]);
        let typeParameters = [];
        if (this.peek().type === TokenType.LT) {
            this.advance(); // consume <
            typeParameters = this.parseTypeParameterList();
            typeParameters.forEach((tp) => this.typeParamNames.add(tp.name));
        }
        this.skipNewlines();
        const variants = [];
        const payloads = {};
        while (this.peek().type !== TokenType.SEMICOLON) {
            const variantToken = this.expect([TokenType.IDENTIFIER]);
            variants.push(variantToken.value);
            if (this.peek().type === TokenType.LPAREN) {
                this.advance(); // consume (
                this.skipNewlines();
                const types = [];
                while (this.peek().type !== TokenType.RPAREN) {
                    types.push(this.parseType());
                    // Optional documentation name: Move(i#dx, i#dy)
                    if (this.peek().type === TokenType.IMMUTABLE) {
                        this.advance();
                        this.expect([TokenType.IDENTIFIER]);
                    }
                    if (this.peek().type === TokenType.COMMA) {
                        this.advance();
                    }
                    this.skipNewlines();
                }
                this.expect([TokenType.RPAREN]);
                if (types.length === 0) {
                    throw new ZZError(`Variant '${variantToken.value}' has an empty payload; drop the parentheses`, variantToken.line, variantToken.column);
                }
                payloads[variantToken.value] = types;
            }
            this.skipNewlines();
        }
        this.expect([TokenType.SEMICOLON]);
        typeParameters.forEach((tp) => this.typeParamNames.delete(tp.name));
        return {
            type: "EnumDeclaration",
            name: nameToken.value,
            variants,
            payloads,
            typeParameters,
            exported,
            line: enumToken.line,
            column: enumToken.column,
        };
    }
    // Parse trait declaration: ZZ TraitName [ReturnType] Z methodName(params) ... ;
    parseTraitDeclaration(exported = false) {
        const traitToken = this.advance(); // consume ZZ
        const nameToken = this.expect([TokenType.IDENTIFIER]);
        this.skipNewlines();
        const methods = [];
        // Add "Self" as a type parameter in scope during trait parsing
        this.typeParamNames.add("Self");
        while (this.peek().type !== TokenType.SEMICOLON) {
            methods.push(this.parseTraitMethodSignature());
            this.skipNewlines();
        }
        this.expect([TokenType.SEMICOLON]);
        // Remove "Self" from scope
        this.typeParamNames.delete("Self");
        return {
            type: "TraitDeclaration",
            name: nameToken.value,
            methods,
            exported,
            line: traitToken.line,
            column: traitToken.column,
        };
    }
    // Parse trait method signature: [ReturnType] Z methodName(params)
    parseTraitMethodSignature() {
        let returnType = "void";
        if (!(this.peek().type === TokenType.FUNC && this.peekNext()?.type === TokenType.IDENTIFIER)) {
            returnType = this.parseType();
        }
        this.expect([TokenType.FUNC]); // consume Z
        const nameToken = this.expect([TokenType.IDENTIFIER]);
        const parameters = this.parseParameterList();
        return {
            name: nameToken.value,
            parameters,
            returnType,
        };
    }
    parseStructDeclaration(exported = false) {
        const structToken = this.advance(); // consume S
        const nameToken = this.expect([TokenType.IDENTIFIER]);
        this.skipNewlines();
        // Parse type parameters if present: S Stack<T> or S Pair<A, B> or S Stack<T: Printable>
        let typeParameters = [];
        if (this.peek().type === TokenType.LT) {
            this.advance(); // consume <
            typeParameters = this.parseTypeParameterList();
            this.skipNewlines();
            // Add type params to scope for parsing fields/methods
            typeParameters.forEach((tp) => this.typeParamNames.add(tp.name));
        }
        // Parse trait implementations: S Point : Printable, Comparable
        let traitImplements = [];
        if (this.peek().type === TokenType.ELSE) {
            this.advance(); // consume :
            this.skipNewlines();
            while (true) {
                const traitNameToken = this.expect([TokenType.IDENTIFIER]);
                traitImplements.push(traitNameToken.value);
                this.skipNewlines();
                if (this.peek().type === TokenType.COMMA) {
                    this.advance();
                    this.skipNewlines();
                }
                else {
                    break;
                }
            }
        }
        const fields = [];
        const methods = [];
        while (this.peek().type !== TokenType.SEMICOLON) {
            const declKind = this.peek().type === TokenType.FUNC && this.peekNext()?.type === TokenType.IDENTIFIER
                ? "function"
                : this.typedDeclarationKind(0);
            if (declKind === "function") {
                methods.push(this.parseStructMethod());
            }
            else if (declKind === "variable") {
                fields.push(this.parseStructField());
            }
            else {
                throw new ZZError(`Unexpected token '${this.peek().value}' in struct body`, this.peek().line, this.peek().column);
            }
            this.skipNewlines();
        }
        this.expect([TokenType.SEMICOLON]);
        // Remove type params from scope
        typeParameters.forEach((tp) => this.typeParamNames.delete(tp.name));
        return {
            type: "StructDeclaration",
            name: nameToken.value,
            typeParameters,
            fields,
            methods,
            exported,
            traitImplements,
            line: structToken.line,
            column: structToken.column,
        };
    }
    parseStructField() {
        const dataType = this.parseType();
        this.expect([TokenType.IMMUTABLE]); // Fields use # (immutable declaration syntax)
        const nameToken = this.expect([TokenType.IDENTIFIER]);
        this.skipNewlines();
        return {
            name: nameToken.value,
            dataType,
        };
    }
    parseStructMethod() {
        const startToken = this.peek();
        let returnType = "void";
        if (!(this.peek().type === TokenType.FUNC && this.peekNext()?.type === TokenType.IDENTIFIER)) {
            returnType = this.parseType();
        }
        this.expect([TokenType.FUNC]);
        const nameToken = this.expect([TokenType.IDENTIFIER]);
        const parameters = this.parseParameterList();
        this.skipNewlines();
        const { body, returnExpression } = this.parseFunctionBody(returnType);
        return {
            name: nameToken.value,
            parameters,
            returnType,
            body,
            returnExpression,
            line: startToken.line,
            column: startToken.column,
        };
    }
    parseFunctionDeclaration(exported = false) {
        let typeParameters = [];
        const startToken = this.peek();
        // Type parameters: <T, U> or <T: Printable>
        if (this.peek().type === TokenType.LT) {
            this.advance(); // consume <
            typeParameters = this.parseTypeParameterList();
            this.skipNewlines();
            typeParameters.forEach((tp) => this.typeParamNames.add(tp.name));
        }
        // Return type (absent for void functions: Z name(...))
        let returnType = "void";
        if (!(this.peek().type === TokenType.FUNC && this.peekNext()?.type === TokenType.IDENTIFIER)) {
            returnType = this.parseType();
        }
        this.expect([TokenType.FUNC]);
        const nameToken = this.expect([TokenType.IDENTIFIER]);
        const parameters = this.parseParameterList();
        this.skipNewlines();
        const { body, returnExpression } = this.parseFunctionBody(returnType);
        typeParameters.forEach((tp) => this.typeParamNames.delete(tp.name));
        return {
            type: "FunctionDeclaration",
            name: nameToken.value,
            typeParameters,
            parameters,
            returnType,
            body,
            returnExpression,
            exported,
            line: startToken.line,
            column: startToken.column,
        };
    }
    // Parameter list: (Type#name Type#name ...) — commas optional
    parseParameterList() {
        this.expect([TokenType.LPAREN]);
        this.skipNewlines();
        const parameters = [];
        while (this.peek().type !== TokenType.RPAREN) {
            const dataType = this.parseType();
            this.expect([TokenType.IMMUTABLE]); // Parameters are always immutable
            const nameToken = this.expect([TokenType.IDENTIFIER]);
            parameters.push({ dataType, name: nameToken.value });
            if (this.peek().type === TokenType.COMMA) {
                this.advance();
            }
            this.skipNewlines();
        }
        this.expect([TokenType.RPAREN]);
        return parameters;
    }
    // Function body up to and including the closing ; — the last expression is the return value
    parseFunctionBody(returnType) {
        const { body, result } = this.parseBodyItems(() => this.peek().type === TokenType.SEMICOLON);
        this.expect([TokenType.SEMICOLON]);
        this.skipNewlines();
        let returnExpression = null;
        if (result) {
            if (returnType !== "void") {
                returnExpression = result;
            }
            else {
                body.push(this.resultToStatement(result));
            }
        }
        return { body, returnExpression };
    }
    parseExpressionStatement() {
        const token = this.peek();
        const expression = this.parseExpression();
        this.expectEndOfStatement();
        return {
            type: "ExpressionStatement",
            expression,
            line: token.line,
            column: token.column,
        };
    }
    parseSpawnStatement() {
        const spawnToken = this.peek();
        const expr = this.parseSpawnExpression();
        this.expectEndOfStatement();
        return {
            type: "ExpressionStatement",
            expression: expr,
            line: spawnToken.line,
            column: spawnToken.column,
        };
    }
    // Parse statements until we hit ; (end of block)
    parseBlock() {
        const { body, result } = this.parseBodyItems(() => this.peek().type === TokenType.SEMICOLON);
        if (result) {
            body.push(this.resultToStatement(result));
        }
        this.expect([TokenType.SEMICOLON]);
        this.skipNewlines();
        return body;
    }
    // Expression parsing with operator precedence (lowest to highest):
    // 1. Logical OR: ||
    // 2. Logical AND: &&
    // 3. Equality: == !=
    // 4. Comparison: > < >= <=
    // 5. Range: .. (for arrays like 5..8)
    // 6. Additive: + -
    // 7. Multiplicative: * / %
    // 8. Exponent: **
    // 9. Unary: - !
    // 10. Primary: literals, identifiers, (expr)
    parseExpression() {
        this.enterParse("expression");
        try {
            return this.parseOr();
        }
        finally {
            this.exitParse();
        }
    }
    parseOr() {
        let left = this.parseAnd();
        while (this.peek().type === TokenType.OR) {
            const operatorToken = this.advance();
            const right = this.parseAnd();
            left = {
                type: "BinaryExpression",
                operator: "||",
                left,
                right,
                line: operatorToken.line,
                column: operatorToken.column,
            };
        }
        return left;
    }
    parseAnd() {
        let left = this.parseEquality();
        while (this.peek().type === TokenType.AND) {
            const operatorToken = this.advance();
            const right = this.parseEquality();
            left = {
                type: "BinaryExpression",
                operator: "&&",
                left,
                right,
                line: operatorToken.line,
                column: operatorToken.column,
            };
        }
        return left;
    }
    parseEquality() {
        let left = this.parseComparison();
        while (this.peek().type === TokenType.EQ || this.peek().type === TokenType.NEQ) {
            const operatorToken = this.advance();
            const operator = operatorToken.value;
            const right = this.parseComparison();
            left = {
                type: "BinaryExpression",
                operator,
                left,
                right,
                line: operatorToken.line,
                column: operatorToken.column,
            };
        }
        return left;
    }
    parseComparison() {
        let left = this.parseRange();
        while (this.peek().type === TokenType.GT ||
            this.peek().type === TokenType.LT ||
            this.peek().type === TokenType.GTE ||
            this.peek().type === TokenType.LTE) {
            const operatorToken = this.advance();
            const operator = operatorToken.value;
            const right = this.parseRange();
            left = {
                type: "BinaryExpression",
                operator,
                left,
                right,
                line: operatorToken.line,
                column: operatorToken.column,
            };
        }
        return left;
    }
    parseRange() {
        const left = this.parseAdditive();
        // Range expression: 5..8 creates [5, 6, 7, 8]
        if (this.peek().type === TokenType.DOT_DOT) {
            const operatorToken = this.advance();
            const right = this.parseAdditive();
            return {
                type: "RangeExpression",
                start: left,
                end: right,
                line: operatorToken.line,
                column: operatorToken.column,
            };
        }
        return left;
    }
    parseAdditive() {
        let left = this.parseMultiplicative();
        while (this.peek().type === TokenType.PLUS || this.peek().type === TokenType.MINUS) {
            const operatorToken = this.advance();
            const operator = operatorToken.value;
            const right = this.parseMultiplicative();
            left = {
                type: "BinaryExpression",
                operator,
                left,
                right,
                line: operatorToken.line,
                column: operatorToken.column,
            };
        }
        return left;
    }
    parseMultiplicative() {
        let left = this.parseExponent();
        while (this.peek().type === TokenType.STAR ||
            this.peek().type === TokenType.SLASH ||
            this.peek().type === TokenType.PERCENT) {
            const operatorToken = this.advance();
            const operator = operatorToken.value;
            const right = this.parseExponent();
            left = {
                type: "BinaryExpression",
                operator,
                left,
                right,
                line: operatorToken.line,
                column: operatorToken.column,
            };
        }
        return left;
    }
    parseExponent() {
        const left = this.parseUnary();
        // Right-associative: 2 ** 3 ** 2 = 2 ** (3 ** 2)
        if (this.peek().type === TokenType.STAR_STAR) {
            const operatorToken = this.advance();
            const right = this.parseExponent(); // recursive for right-associativity
            return {
                type: "BinaryExpression",
                operator: "**",
                left,
                right,
                line: operatorToken.line,
                column: operatorToken.column,
            };
        }
        return left;
    }
    parseUnary() {
        if (this.peek().type === TokenType.MINUS) {
            const operatorToken = this.advance();
            const operand = this.parseUnary();
            return {
                type: "UnaryExpression",
                operator: "-",
                operand,
                line: operatorToken.line,
                column: operatorToken.column,
            };
        }
        if (this.peek().type === TokenType.NOT) {
            const operatorToken = this.advance();
            const operand = this.parseUnary();
            return {
                type: "UnaryExpression",
                operator: "!",
                operand,
                line: operatorToken.line,
                column: operatorToken.column,
            };
        }
        return this.parsePrimary();
    }
    parsePrimary() {
        const token = this.peek();
        if (token.type === TokenType.STRING_LITERAL) {
            return this.parseStringLiteral();
        }
        if (token.type === TokenType.INTERP_STRING) {
            return this.parseInterpolatedString();
        }
        if (token.type === TokenType.NUMBER_LITERAL) {
            return this.parseNumberLiteral();
        }
        if (token.type === TokenType.BOOL_LITERAL) {
            return this.parseBoolLiteral();
        }
        // Null literal: _
        if (token.type === TokenType.NULL) {
            this.advance();
            return {
                type: "NullLiteral",
                line: token.line,
                column: token.column,
            };
        }
        if (token.type === TokenType.IDENTIFIER) {
            return this.parseIdentifier();
        }
        // Cast expressions: s(expr), i(expr), f(expr), b(expr)
        if (this.isCastToken(token.type)) {
            return this.parsePostfix(this.parseCastExpression(), token);
        }
        // Parenthesized expression or tuple literal
        if (token.type === TokenType.LPAREN) {
            this.advance(); // consume (
            const firstExpr = this.parseExpression();
            // Check if this is a tuple (has comma) or just parenthesized expression
            if (this.peek().type === TokenType.COMMA) {
                // This is a tuple literal: (expr, expr, ...)
                const elements = [firstExpr];
                while (this.peek().type === TokenType.COMMA) {
                    this.advance(); // consume comma
                    elements.push(this.parseExpression());
                }
                this.expect([TokenType.RPAREN]);
                return {
                    type: "TupleLiteral",
                    elements,
                    line: token.line,
                    column: token.column,
                };
            }
            // Just a parenthesized expression
            this.expect([TokenType.RPAREN]);
            return this.parsePostfix(firstExpr, token);
        }
        // Array literal: [1, 2, 3]
        if (token.type === TokenType.LBRACKET) {
            return this.parsePostfix(this.parseArrayLiteral(), token);
        }
        // J literal: { key: value, key2: value2 }
        if (token.type === TokenType.LBRACE) {
            return this.parseJLiteral();
        }
        // Match expression as expression: i#x = ??(val) | ... ;
        if (token.type === TokenType.MATCH) {
            return this.parseMatchExpression(true);
        }
        // If as expression: i#x = ?(cond) a : b ;
        if (token.type === TokenType.IF && this.peekNext()?.type === TokenType.LPAREN) {
            const ifStmt = this.parseIfStatement(true);
            const asMatch = this.ifToMatchExpression(ifStmt);
            if (!asMatch) {
                throw new ZZError(`An if used as a value needs an else branch, and every branch must end with a value`, token.line, token.column);
            }
            return asMatch;
        }
        // Spawn expression: ~> functionCall()
        if (token.type === TokenType.SPAWN) {
            return this.parseSpawnExpression();
        }
        // Compile-time expression: ${expr}
        if (token.type === TokenType.COMPTIME_START) {
            return this.parseCompTimeExpression();
        }
        throw new ZZError(`Expected expression, got '${token.value}'`, token.line, token.column);
    }
    isCastToken(type) {
        return [
            TokenType.CAST_STRING,
            TokenType.CAST_INT,
            TokenType.CAST_FLOAT,
            TokenType.CAST_BOOL,
            TokenType.CAST_TUPLE_INT,
            TokenType.CAST_TUPLE_FLOAT,
            TokenType.CAST_TUPLE_STRING,
            TokenType.CAST_TUPLE_BOOL,
        ].includes(type);
    }
    isTupleCastToken(type) {
        return [
            TokenType.CAST_TUPLE_INT,
            TokenType.CAST_TUPLE_FLOAT,
            TokenType.CAST_TUPLE_STRING,
            TokenType.CAST_TUPLE_BOOL,
        ].includes(type);
    }
    tupleCastTokenToElementType(token) {
        switch (token.type) {
            case TokenType.CAST_TUPLE_INT:
                return "int";
            case TokenType.CAST_TUPLE_FLOAT:
                return "float";
            case TokenType.CAST_TUPLE_STRING:
                return "string";
            case TokenType.CAST_TUPLE_BOOL:
                return "bool";
            default:
                throw new Error(`Invalid tuple cast token: ${token.type}`);
        }
    }
    parseCastExpression() {
        const token = this.advance();
        let targetType;
        if (this.isTupleCastToken(token.type)) {
            const elementType = this.tupleCastTokenToElementType(token);
            const length = token.tupleLength === "N" ? undefined : parseInt(token.tupleLength, 10);
            targetType = { kind: "tuple", elementType, length };
        }
        else {
            switch (token.type) {
                case TokenType.CAST_STRING:
                    targetType = "string";
                    break;
                case TokenType.CAST_INT:
                    targetType = "int";
                    break;
                case TokenType.CAST_FLOAT:
                    targetType = "float";
                    break;
                case TokenType.CAST_BOOL:
                    targetType = "bool";
                    break;
                default:
                    throw new Error(`Invalid cast token: ${token.type}`);
            }
        }
        // The ( was already consumed by the lexer
        const expression = this.parseExpression();
        this.expect([TokenType.RPAREN]);
        return {
            type: "CastExpression",
            targetType,
            expression,
            line: token.line,
            column: token.column,
        };
    }
    parseInterpolatedString() {
        const token = this.advance();
        const raw = token.value;
        const parts = [];
        let i = 0;
        let textStart = 0;
        while (i < raw.length) {
            if (raw[i] === "{") {
                // Add text before this {
                if (i > textStart) {
                    parts.push({ kind: "text", value: raw.slice(textStart, i) });
                }
                // Find matching }
                let braceDepth = 1;
                let j = i + 1;
                while (j < raw.length && braceDepth > 0) {
                    if (raw[j] === "{")
                        braceDepth++;
                    else if (raw[j] === "}")
                        braceDepth--;
                    j++;
                }
                // Extract expression content
                const exprContent = raw.slice(i + 1, j - 1);
                // Parse the expression
                const lexer = new Lexer(exprContent);
                const exprTokens = lexer.tokenize();
                // Same known type names as the enclosing file (enum/struct names in {...})
                const exprParser = new Parser(exprTokens, {
                    structNames: this.structNames,
                    enumNames: this.enumNames,
                    traitNames: this.traitNames,
                });
                const expr = exprParser.parseExpression();
                parts.push({ kind: "expr", value: expr });
                i = j;
                textStart = j;
            }
            else {
                i++;
            }
        }
        // Add remaining text
        if (textStart < raw.length) {
            parts.push({ kind: "text", value: raw.slice(textStart) });
        }
        return {
            type: "InterpolatedString",
            parts,
            line: token.line,
            column: token.column,
        };
    }
    parseStringLiteral() {
        const token = this.advance();
        return {
            type: "StringLiteral",
            value: token.value,
            line: token.line,
            column: token.column,
        };
    }
    parseNumberLiteral() {
        const token = this.advance();
        const value = parseFloat(token.value);
        const isFloat = token.value.includes(".");
        return {
            type: "NumberLiteral",
            value,
            isFloat,
            line: token.line,
            column: token.column,
        };
    }
    parseBoolLiteral() {
        const token = this.advance();
        return {
            type: "BoolLiteral",
            value: token.value === "true",
            line: token.line,
            column: token.column,
        };
    }
    parseIdentifier() {
        const token = this.advance();
        const expr = {
            type: "Identifier",
            name: token.value,
            line: token.line,
            column: token.column,
        };
        return this.parsePostfix(expr, token);
    }
    // Postfix operations: function calls, struct instantiation, index access, member access, method calls.
    // Calls only apply to a bare name; the rest also follow (expr), [..] and casts: (a + b).len()
    parsePostfix(start, token) {
        let expr = start;
        while (true) {
            // Generic struct instantiation or function call: Name<Type>(...)
            if (this.peek().type === TokenType.LT && expr.type === "Identifier") {
                const savedPos = this.pos;
                let typeArgs = null;
                try {
                    this.advance(); // consume <
                    typeArgs = this.parseTypeArgumentList();
                }
                catch {
                    typeArgs = null;
                }
                if (!typeArgs || this.peek().type !== TokenType.LPAREN) {
                    // Not Name<...>(...): it's a comparison
                    this.pos = savedPos;
                    break;
                }
                const name = expr.name;
                const args = this.parseCallArguments();
                if (this.structNames.has(name)) {
                    expr = {
                        type: "StructInstantiation",
                        structName: name,
                        arguments: args,
                        typeArguments: typeArgs,
                        line: token.line,
                        column: token.column,
                    };
                }
                else {
                    expr = {
                        type: "FunctionCall",
                        name,
                        arguments: args,
                        typeArguments: typeArgs,
                        line: token.line,
                        column: token.column,
                    };
                }
            }
            else if (this.peek().type === TokenType.LPAREN) {
                if (expr.type !== "Identifier")
                    break;
                const name = expr.name;
                const args = this.parseCallArguments();
                if (this.structNames.has(name)) {
                    expr = {
                        type: "StructInstantiation",
                        structName: name,
                        arguments: args,
                        line: token.line,
                        column: token.column,
                    };
                }
                else {
                    expr = {
                        type: "FunctionCall",
                        name,
                        arguments: args,
                        line: token.line,
                        column: token.column,
                    };
                }
            }
            else if (this.peek().type === TokenType.LBRACKET) {
                // Index access: arr[0]
                this.advance(); // consume [
                const index = this.parseExpression();
                this.expect([TokenType.RBRACKET]);
                expr = {
                    type: "IndexAccess",
                    array: expr,
                    index,
                    line: token.line,
                    column: token.column,
                };
            }
            else if (this.peek().type === TokenType.DOT) {
                // Property access, method call, or enum variant: obj.prop, obj.method(), Color.Red, Msg.Set(x)
                this.advance(); // consume .
                const memberToken = this.expect([TokenType.IDENTIFIER]);
                if (expr.type === "Identifier" && this.enumNames.has(expr.name)) {
                    const access = {
                        type: "EnumAccess",
                        enumName: expr.name,
                        variant: memberToken.value,
                        line: token.line,
                        column: token.column,
                    };
                    if (this.peek().type === TokenType.LPAREN) {
                        access.arguments = this.parseCallArguments().map((a) => a.value);
                    }
                    expr = access;
                }
                else if (this.peek().type === TokenType.LPAREN) {
                    const args = this.parseCallArguments();
                    const call = {
                        type: "MethodCall",
                        object: expr,
                        method: memberToken.value,
                        arguments: args.filter((a) => !a.name).map((a) => a.value),
                        line: token.line,
                        column: token.column,
                    };
                    const named = args.filter((a) => a.name);
                    if (named.length > 0) {
                        call.namedArguments = named.map((a) => ({ name: a.name, value: a.value }));
                    }
                    expr = call;
                }
                else {
                    expr = {
                        type: "MemberExpression",
                        object: expr,
                        property: memberToken.value,
                        line: token.line,
                        column: token.column,
                    };
                }
            }
            else {
                break;
            }
        }
        return expr;
    }
    // Call arguments: ( [name=]expr, [name=]expr, ... ) — newlines allowed between arguments
    parseCallArguments() {
        this.expect([TokenType.LPAREN]);
        this.skipNewlines();
        const args = [];
        while (this.peek().type !== TokenType.RPAREN) {
            if (this.peek().type === TokenType.IDENTIFIER && this.peekNext()?.type === TokenType.EQUALS) {
                const argNameToken = this.advance();
                this.advance(); // consume =
                this.skipNewlines();
                args.push({ name: argNameToken.value, value: this.parseExpression() });
            }
            else {
                args.push({ value: this.parseExpression() });
            }
            this.skipNewlines();
            if (this.peek().type === TokenType.COMMA) {
                this.advance();
                this.skipNewlines();
            }
            else if (this.peek().type !== TokenType.RPAREN) {
                throw new ZZError(`Expected ',' or ')' in argument list, got '${this.peek().value}'`, this.peek().line, this.peek().column);
            }
        }
        this.expect([TokenType.RPAREN]);
        return args;
    }
    parseArrayLiteral() {
        const token = this.advance(); // consume [
        const elements = [];
        // Skip newlines for multi-line arrays
        this.skipNewlines();
        while (this.peek().type !== TokenType.RBRACKET) {
            elements.push(this.parseExpression());
            // Skip newlines after expression
            this.skipNewlines();
            if (this.peek().type === TokenType.COMMA) {
                this.advance();
                // Skip newlines after comma
                this.skipNewlines();
            }
        }
        this.expect([TokenType.RBRACKET]);
        return {
            type: "ArrayLiteral",
            elements,
            line: token.line,
            column: token.column,
        };
    }
    // Helper methods
    isTypeToken(type) {
        return [
            TokenType.TYPE_STRING,
            TokenType.TYPE_INT,
            TokenType.TYPE_FLOAT,
            TokenType.TYPE_BOOL,
            TokenType.TYPE_J,
            TokenType.TYPE_TUPLE_INT,
            TokenType.TYPE_TUPLE_FLOAT,
            TokenType.TYPE_TUPLE_STRING,
            TokenType.TYPE_TUPLE_BOOL,
        ].includes(type);
    }
    isTupleTypeToken(type) {
        return [
            TokenType.TYPE_TUPLE_INT,
            TokenType.TYPE_TUPLE_FLOAT,
            TokenType.TYPE_TUPLE_STRING,
            TokenType.TYPE_TUPLE_BOOL,
        ].includes(type);
    }
    tupleTokenToElementType(token) {
        switch (token.type) {
            case TokenType.TYPE_TUPLE_INT:
                return "int";
            case TokenType.TYPE_TUPLE_FLOAT:
                return "float";
            case TokenType.TYPE_TUPLE_STRING:
                return "string";
            case TokenType.TYPE_TUPLE_BOOL:
                return "bool";
            default:
                throw new Error(`Invalid tuple type token: ${token.type}`);
        }
    }
    tokenToDataType(type) {
        switch (type) {
            case TokenType.TYPE_STRING:
                return "string";
            case TokenType.TYPE_INT:
                return "int";
            case TokenType.TYPE_FLOAT:
                return "float";
            case TokenType.TYPE_BOOL:
                return "bool";
            default:
                throw new Error(`Invalid type token: ${type}`);
        }
    }
    // Parse type parameter list: < T [: Trait] [, U [: Trait]]* >
    // Assumes LT already consumed
    parseTypeParameterList() {
        const typeParams = [];
        while (this.peek().type !== TokenType.GT) {
            const nameToken = this.expect([TokenType.IDENTIFIER]);
            let constraint;
            // Parse optional constraint: T: TraitName
            if (this.peek().type === TokenType.ELSE) {
                this.advance(); // consume :
                const traitToken = this.expect([TokenType.IDENTIFIER]);
                constraint = traitToken.value;
            }
            typeParams.push({ name: nameToken.value, constraint });
            if (this.peek().type === TokenType.COMMA) {
                this.advance();
                this.skipNewlines();
            }
            else if (this.peek().type !== TokenType.GT) {
                throw new Error(`Expected ',' or '>' in type parameter list at line ${this.peek().line}`);
            }
        }
        this.expect([TokenType.GT]);
        return typeParams;
    }
    // Parse type argument list: < Type [, Type]* >
    // Assumes LT already consumed
    parseTypeArgumentList() {
        const typeArgs = [];
        while (true) {
            if (this.peek().type === TokenType.CONTINUE)
                this.splitShiftToken();
            if (this.peek().type === TokenType.GT)
                break;
            typeArgs.push(this.parseType());
            if (this.peek().type === TokenType.COMMA) {
                this.advance();
                this.skipNewlines();
            }
            else {
                if (this.peek().type === TokenType.CONTINUE)
                    this.splitShiftToken();
                if (this.peek().type !== TokenType.GT) {
                    throw new ZZError(`Expected ',' or '>' in type argument list`, this.peek().line, this.peek().column);
                }
            }
        }
        this.expect([TokenType.GT]);
        return typeArgs;
    }
    // A `>>` token closing nested type arguments (Stack<Stack<i>>) is really two `>` tokens
    splitShiftToken(offset = 0) {
        const t = this.tokens[this.pos + offset];
        this.tokens.splice(this.pos + offset, 1, { ...t, type: TokenType.GT, value: ">" }, { ...t, type: TokenType.GT, value: ">", column: t.column + 1 });
    }
    // ---------------------------------------------------------------------------
    // Types
    //
    //   Type     := Atom Suffix* ( 'Z' FnParams Suffix* )*        i Z(i) is "function i -> i"
    //   Atom     := s | i | f | b | J | tuple | TypeParam | Trait
    //             | Struct TypeArgs? | Enum TypeArgs?
    //             | '{' Type ':' Type '}'                          map
    //             | 'Z' FnParams                                   void function
    //   FnParams := '(' [ Type (','? Type)* ] ')'
    //   Suffix   := '[' NUMBER? ']'
    // ---------------------------------------------------------------------------
    parseType() {
        let type = this.parseArraySuffixes(this.parseTypeAtom());
        while (this.peek().type === TokenType.FUNC && this.peekNext()?.type === TokenType.LPAREN) {
            this.advance(); // consume Z
            const params = this.parseFnTypeParams();
            type = this.parseArraySuffixes({ kind: "function", params, returnType: type });
        }
        return type;
    }
    parseTypeAtom() {
        const token = this.peek();
        if (token.type === TokenType.FUNC && this.peekNext()?.type === TokenType.LPAREN) {
            this.advance(); // consume Z
            return { kind: "function", params: this.parseFnTypeParams(), returnType: "void" };
        }
        if (token.type === TokenType.LBRACE) {
            this.advance(); // consume {
            const keyType = this.parseType();
            this.expect([TokenType.ELSE]); // :
            const valueType = this.parseType();
            this.expect([TokenType.RBRACE]);
            return { kind: "map", keyType, valueType };
        }
        if (token.type === TokenType.TYPE_J) {
            this.advance();
            return { kind: "j" };
        }
        if (this.isTupleTypeToken(token.type)) {
            this.advance();
            const elementType = this.tupleTokenToElementType(token);
            const length = token.tupleLength === "N" ? undefined : parseInt(token.tupleLength, 10);
            return { kind: "tuple", elementType, length };
        }
        if (this.isTypeToken(token.type)) {
            this.advance();
            return this.tokenToDataType(token.type);
        }
        if (token.type === TokenType.IDENTIFIER) {
            if (this.typeParamNames.has(token.value)) {
                this.advance();
                return { kind: "typeParameter", name: token.value };
            }
            const primitive = PRIMITIVE_IDENT_TYPES[token.value];
            if (primitive) {
                this.advance();
                return primitive;
            }
            if (this.structNames.has(token.value)) {
                this.advance();
                const structType = { kind: "struct", name: token.value };
                if (this.peek().type === TokenType.LT) {
                    this.advance(); // consume <
                    structType.typeArguments = this.parseTypeArgumentList();
                }
                return structType;
            }
            if (this.enumNames.has(token.value)) {
                this.advance();
                const enumType = { kind: "enum", name: token.value };
                if (this.peek().type === TokenType.LT) {
                    this.advance(); // consume <
                    enumType.typeArguments = this.parseTypeArgumentList();
                }
                return enumType;
            }
            if (this.traitNames.has(token.value)) {
                this.advance();
                return { kind: "trait", name: token.value };
            }
            throw new ZZError(`Unknown type '${token.value}'`, token.line, token.column);
        }
        throw new ZZError(`Expected a type, got '${token.value}'`, token.line, token.column);
    }
    parseFnTypeParams() {
        this.expect([TokenType.LPAREN]);
        this.skipNewlines();
        const params = [];
        while (this.peek().type !== TokenType.RPAREN) {
            params.push(this.parseType());
            // Optional documentation name: Z(i#x, i#y)
            if (this.peek().type === TokenType.IMMUTABLE) {
                this.advance();
                this.expect([TokenType.IDENTIFIER]);
            }
            if (this.peek().type === TokenType.COMMA) {
                this.advance();
            }
            this.skipNewlines();
        }
        this.expect([TokenType.RPAREN]);
        return params;
    }
    parseArraySuffixes(type) {
        let result = type;
        while (this.peek().type === TokenType.LBRACKET) {
            this.advance(); // consume [
            let size;
            if (this.peek().type === TokenType.NUMBER_LITERAL) {
                size = parseInt(this.advance().value, 10);
            }
            this.expect([TokenType.RBRACKET]);
            result = { kind: "array", elementType: result, size };
        }
        return result;
    }
    // Speculative scan mirroring parseType(), starting `offset` tokens ahead. Returns the offset just
    // past the type, or -1 if the tokens there are not a type. Never moves this.pos.
    scanType(offset) {
        let i = this.scanTypeAtom(offset);
        if (i < 0)
            return -1;
        i = this.scanArraySuffixes(i);
        while (this.tokenAt(i)?.type === TokenType.FUNC && this.tokenAt(i + 1)?.type === TokenType.LPAREN) {
            i = this.scanFnTypeParams(i + 1);
            if (i < 0)
                return -1;
            i = this.scanArraySuffixes(i);
        }
        return i;
    }
    tokenAt(offset) {
        return this.tokens[this.pos + offset];
    }
    scanTypeAtom(i) {
        const t = this.tokenAt(i);
        if (!t)
            return -1;
        if (t.type === TokenType.FUNC) {
            return this.tokenAt(i + 1)?.type === TokenType.LPAREN ? this.scanFnTypeParams(i + 1) : -1;
        }
        if (t.type === TokenType.LBRACE) {
            let j = this.scanType(i + 1);
            if (j < 0 || this.tokenAt(j)?.type !== TokenType.ELSE)
                return -1;
            j = this.scanType(j + 1);
            if (j < 0 || this.tokenAt(j)?.type !== TokenType.RBRACE)
                return -1;
            return j + 1;
        }
        if (this.isTypeToken(t.type))
            return i + 1;
        if (t.type === TokenType.IDENTIFIER) {
            if (this.typeParamNames.has(t.value) || PRIMITIVE_IDENT_TYPES[t.value] || this.traitNames.has(t.value))
                return i + 1;
            if (this.structNames.has(t.value) || this.enumNames.has(t.value)) {
                return this.tokenAt(i + 1)?.type === TokenType.LT ? this.scanTypeArgs(i + 1) : i + 1;
            }
        }
        return -1;
    }
    scanTypeArgs(i) {
        // tokenAt(i) is <
        let j = i + 1;
        while (true) {
            j = this.scanType(j);
            if (j < 0)
                return -1;
            const t = this.tokenAt(j)?.type;
            if (t === TokenType.COMMA) {
                j++;
                continue;
            }
            if (t === TokenType.CONTINUE) {
                this.splitShiftToken(j);
                return j + 1;
            }
            return t === TokenType.GT ? j + 1 : -1;
        }
    }
    scanFnTypeParams(i) {
        // tokenAt(i) is (
        let j = i + 1;
        while (this.tokenAt(j)?.type === TokenType.NEWLINE)
            j++;
        while (this.tokenAt(j)?.type !== TokenType.RPAREN) {
            j = this.scanType(j);
            if (j < 0)
                return -1;
            if (this.tokenAt(j)?.type === TokenType.IMMUTABLE && this.tokenAt(j + 1)?.type === TokenType.IDENTIFIER)
                j += 2;
            if (this.tokenAt(j)?.type === TokenType.COMMA)
                j++;
            while (this.tokenAt(j)?.type === TokenType.NEWLINE)
                j++;
            if (j >= this.tokens.length - this.pos)
                return -1;
        }
        return j + 1;
    }
    scanArraySuffixes(i) {
        while (this.tokenAt(i)?.type === TokenType.LBRACKET) {
            let j = i + 1;
            if (this.tokenAt(j)?.type === TokenType.NUMBER_LITERAL)
                j++;
            if (this.tokenAt(j)?.type !== TokenType.RBRACKET)
                return i;
            i = j + 1;
        }
        return i;
    }
    // Is there a typed declaration `offset` tokens ahead? `T#x`/`T~x` is a variable, `T Z name(` a function.
    typedDeclarationKind(offset) {
        const end = this.scanType(offset);
        if (end < 0)
            return null;
        const after = this.tokenAt(end)?.type;
        if (after === TokenType.IMMUTABLE || after === TokenType.MUTABLE)
            return "variable";
        if (after === TokenType.FUNC && this.tokenAt(end + 1)?.type === TokenType.IDENTIFIER)
            return "function";
        return null;
    }
    // At `<`: does a generic function declaration follow? (<T> R Z name or <T> Z name)
    isGenericFunctionStart() {
        let lookAhead = 1;
        let depth = 1;
        while (this.pos + lookAhead < this.tokens.length && depth > 0) {
            const t = this.tokens[this.pos + lookAhead];
            if (t.type === TokenType.LT)
                depth++;
            else if (t.type === TokenType.GT)
                depth--;
            else if (t.type === TokenType.NEWLINE || t.type === TokenType.SEMICOLON)
                return false;
            lookAhead++;
        }
        while (this.tokens[this.pos + lookAhead]?.type === TokenType.NEWLINE)
            lookAhead++;
        const after = this.tokens[this.pos + lookAhead];
        if (!after)
            return false;
        return after.type === TokenType.FUNC || this.isTypeToken(after.type) || after.type === TokenType.IDENTIFIER || after.type === TokenType.LBRACE;
    }
    // Parse compile-time expression: ${expr}
    parseCompTimeExpression() {
        const token = this.peek();
        this.advance(); // consume ${ (already tokenized as COMPTIME_START)
        const expression = this.parseExpression();
        this.expect([TokenType.RBRACE]); // consume }
        return {
            type: "CompTimeExpression",
            expression,
            line: token.line,
            column: token.column,
        };
    }
    // Parse compile-time function declaration: $Z name(params) body;
    parseCompTimeFunctionDeclaration() {
        const startToken = this.advance(); // consume $Z
        // Optional return type before the function name: $Z i factorial(i#n) or $Z myFunc()
        let returnType = "void";
        if (!(this.peek().type === TokenType.IDENTIFIER && this.peekNext()?.type === TokenType.LPAREN)) {
            returnType = this.parseType();
        }
        const nameToken = this.expect([TokenType.IDENTIFIER]);
        const name = nameToken.value;
        const parameters = this.parseParameterList();
        this.skipNewlines();
        // Function body
        const body = [];
        let returnExpression = null;
        while (this.peek().type !== TokenType.SEMICOLON) {
            this.skipNewlines();
            if (this.peek().type === TokenType.SEMICOLON)
                break;
            // Check if this could be a return expression (last thing before ;)
            const savedPos = this.pos;
            const potentialExpr = this.tryParseExpression();
            if (potentialExpr)
                this.skipNewlines();
            if (potentialExpr && this.peek().type === TokenType.SEMICOLON) {
                returnExpression = potentialExpr;
            }
            else {
                this.pos = savedPos;
                body.push(this.parseStatement());
            }
        }
        this.expect([TokenType.SEMICOLON]);
        this.skipNewlines();
        return {
            type: "CompTimeFunctionDeclaration",
            name,
            parameters,
            returnType,
            body,
            returnExpression,
            line: startToken.line,
            column: startToken.column,
        };
    }
    // Try to parse an expression, return null if it fails
    tryParseExpression() {
        try {
            return this.parseExpression();
        }
        catch {
            return null;
        }
    }
    peek() {
        // Return EOF token if past the end to prevent undefined errors
        if (this.pos >= this.tokens.length) {
            return { type: TokenType.EOF, value: "", line: 0, column: 0 };
        }
        return this.tokens[this.pos];
    }
    peekNext() {
        return this.tokens[this.pos + 1];
    }
    advance() {
        // Return EOF token if past the end to prevent undefined errors
        if (this.pos >= this.tokens.length) {
            return { type: TokenType.EOF, value: "", line: 0, column: 0 };
        }
        return this.tokens[this.pos++];
    }
    expect(types) {
        const token = this.peek();
        if (!types.includes(token.type)) {
            const expected = types.map((t) => t.toString()).join(" or ");
            throw new ZZError(`Expected ${expected}, got '${token.value}'`, token.line, token.column);
        }
        return this.advance();
    }
    // A statement ends at a newline, or right before the token that closes its block
    // (`;`, a match arm's `|`, or an if's `:` / `:?`), so one-liners work: ?(x) y = 1 ;
    expectEndOfStatement() {
        const token = this.peek();
        const closesBlock = token.type === TokenType.SEMICOLON ||
            token.type === TokenType.PIPE ||
            token.type === TokenType.ELSE ||
            token.type === TokenType.ELSE_IF;
        if (token.type !== TokenType.NEWLINE && token.type !== TokenType.EOF && !closesBlock) {
            throw new ZZError(`Expected end of statement`, token.line, token.column);
        }
        this.skipNewlines();
    }
    skipNewlines() {
        while (this.peek()?.type === TokenType.NEWLINE) {
            this.advance();
        }
    }
    isAtEnd() {
        return this.peek()?.type === TokenType.EOF;
    }
}
