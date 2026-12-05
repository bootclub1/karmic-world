# ══════════════════════════════════════════════════════════════
#  aibot 快捷命令（可选，不装 make 也能直接用 node 命令）
# ══════════════════════════════════════════════════════════════

NODE ?= node
NPM  ?= npm

.PHONY: help test lint ci gate doctor tools chat clean install-hooks

help:  ## 显示可用命令
	@grep -E '^[a-zA-Z_-]+:.*?## .*$$' $(MAKEFILE_LIST) \
		| awk 'BEGIN {FS = ":.*?## "}; {printf "  \033[36m%-14s\033[0m %s\n", $$1, $$2}'

test:  ## 运行单元测试
	$(NPM) test

lint:  ## 语法检查
	@for f in $$(find src -name '*.mjs'); do $(NODE) --check "$$f" || exit 1; done
	@echo "语法检查通过"

ci:  ## 完整 CI：语法 + 测试 + 门禁
	$(NPM) run ci

gate:  ## 门禁自测（12 项）
	bash .githooks/selftest.sh

install-hooks:  ## 安装仓库门禁
	bash .githooks/install.sh

doctor:  ## 环境自检
	$(NODE) src/cli.mjs doctor

tools:  ## 列出工具
	$(NODE) src/cli.mjs tools

chat:  ## 交互模式
	$(NODE) src/cli.mjs chat

clean:  ## 清理运行时产物（不含源码）
	@rm -rf .aibot node_modules 2>/dev/null || true
	@echo "已清理 .aibot 与 node_modules"
