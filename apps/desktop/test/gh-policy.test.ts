import { describe, expect, test } from "bun:test";
import { checkSupervisorBash, ghWords } from "../src/main/agents/gh-policy";

function expectAllowed(commands: string[]) {
  for (const command of commands) {
    const reason = checkSupervisorBash(command);
    if (reason) throw new Error(`denied, but should be allowed: ${command}\n${reason}`);
  }
}

function expectDenied(commands: string[], because?: string) {
  for (const command of commands) {
    const reason = checkSupervisorBash(command);
    if (!reason) throw new Error(`allowed, but should be denied: ${command}`);
    expect(reason).toStartWith("Blocked by the kban app: ");
    if (because) expect(reason).toContain(because);
  }
}

describe("read-only gh commands", () => {
  test("are allowed", () => {
    expectAllowed([
      "gh run list",
      "gh run list --limit 5 --branch updates-four --json databaseId,conclusion,name",
      "gh run view 123",
      "gh run view 123 --log",
      "gh run view 123 --log-failed",
      "gh run view 123 --job 456 --log",
      "gh pr list --state open",
      "gh pr view 42 --comments",
      "gh pr diff 42",
      "gh pr checks 42",
      "gh pr status",
      "gh issue list",
      "gh issue view 7",
      "gh repo view",
      "gh workflow list",
      "gh workflow view ci.yml",
      "gh release list",
      "gh release view v1.2.0",
      "gh auth status",
      "gh search prs --repo owner/repo flaky",
      "gh pr view 42 -R owner/repo",
      "  gh pr view 42  ",
    ]);
  });

  test("allow quoted arguments, including --jq filters with pipes inside quotes", () => {
    expectAllowed([
      `gh run list --json conclusion --jq '.[] | select(.conclusion == "failure")'`,
      `gh pr list --search "is:open review:required"`,
      `gh pr view 42 --json title,body --template '{{.title}}'`,
    ]);
  });

  test("gh api with GET is allowed", () => {
    expectAllowed([
      "gh api repos/{owner}/{repo}/actions/runs",
      "gh api /repos/{owner}/{repo}/pulls/42/comments --paginate",
      "gh api 'repos/{owner}/{repo}/actions/runs?per_page=5&branch=main'",
      "gh api -X GET repos/{owner}/{repo}/commits",
      "gh api -XGET repos/{owner}/{repo}/commits",
      "gh api --method=GET repos/{owner}/{repo}/commits",
      "gh api --method get repos/{owner}/{repo}/commits",
      "gh api repos/{owner}/{repo}/actions/jobs/9/logs -i",
      "gh api repos/{owner}/{repo}/pulls/1 -H 'Accept: application/vnd.github.diff'",
      "gh api repos/{owner}/{repo}/pulls --jq '.[].title'",
    ]);
  });
});

describe("gh commands that change things", () => {
  test("are denied", () => {
    expectDenied(
      [
        "gh pr create --fill",
        "gh pr edit 4 --title x",
        "gh pr comment 4 --body hi",
        "gh pr merge 4",
        "gh pr close 4",
        "gh pr review 4 --approve",
        "gh pr ready 4",
        "gh issue create --title x",
        "gh issue comment 4 --body hi",
        "gh issue edit 4 --add-label x",
        "gh issue close 4",
        "gh run rerun 123",
        "gh run cancel 123",
        "gh run delete 123",
        "gh run download 123",
        "gh workflow run ci.yml",
        "gh workflow disable ci.yml",
        "gh release create v1",
        "gh release delete v1",
        "gh repo edit --visibility public",
        "gh repo delete owner/repo",
        "gh secret set X",
        "gh secret list",
        "gh variable set X",
        "gh auth login",
        "gh auth logout",
        "gh auth refresh",
        "gh alias set co 'pr checkout'",
        "gh extension install x/y",
        "gh config get oauth_token",
        "gh label create x",
      ],
      "isn't a read-only gh command",
    );
  });

  test("checking out or pushing is denied", () => {
    expectDenied(["gh pr checkout 4", "gh repo sync"], "may not check out branches or push");
  });

  test("printing the token is denied", () => {
    expectDenied(["gh auth token", "gh auth status --show-token", "gh auth status -t", "gh auth status -ht github.com"]);
  });

  test("gh api writes are denied", () => {
    expectDenied(
      [
        "gh api -X POST repos/{owner}/{repo}/issues",
        "gh api -XPOST repos/{owner}/{repo}/issues",
        "gh api --method POST repos/{owner}/{repo}/issues",
        "gh api --method=DELETE repos/{owner}/{repo}/git/refs/heads/main",
        "gh api -X PATCH repos/{owner}/{repo}",
        "gh api repos/{owner}/{repo}/issues -X put",
      ],
      "only GET is allowed",
    );
    expectDenied(
      [
        "gh api -f x=1 repos/{owner}/{repo}/issues",
        "gh api repos/{owner}/{repo}/issues -F title=x",
        "gh api repos/{owner}/{repo}/issues --field title=x",
        "gh api repos/{owner}/{repo}/issues --field=title=x",
        "gh api repos/{owner}/{repo}/issues --raw-field title=x",
        "gh api repos/{owner}/{repo}/issues --input body.json",
        "gh api repos/{owner}/{repo}/issues -fx=1",
        "gh api repos/{owner}/{repo}/issues -if x=1",
        // A field after an explicit GET still turns into query parameters, but it's refused anyway.
        "gh api -X GET repos/{owner}/{repo}/issues -f state=open",
      ],
      "sends a POST",
    );
  });

  test("other risky gh api options are denied", () => {
    expectDenied([
      "gh api graphql",
      "gh api https://evil.example/x",
      "gh api --hostname evil.example user",
      "gh api --verbose user",
      "gh api -iX POST repos/{owner}/{repo}/issues",
      "gh api user -H 'X-HTTP-Method-Override: POST'",
      "gh api -X",
      "gh api",
      "gh api user other",
    ]);
  });
});

describe("anything but a single gh command", () => {
  test("other programs are denied", () => {
    expectDenied(["ls", "git push", "rm -rf /", "/usr/bin/gh pr view 1", "./gh pr view 1", "ghx pr view", "", "gh", "gh --version", "gh -R o/r pr merge 1"]);
  });

  test("chaining, pipes and redirection are denied", () => {
    expectDenied(
      ["gh run view 1 --log; rm -rf /", "gh pr view && git push", "gh pr view || git push", "gh pr view 1 & git push", "gh run view 1 --log | sh", "gh pr view\ngit push"],
      "only one command",
    );
    expectDenied(["gh run view 1 --log > out.txt", "gh pr view 1 2>&1", "gh api user < /etc/passwd"], "redirection");
  });

  test("substitutions and variables are denied", () => {
    expectDenied(["gh pr view $(git push)", "gh pr view `git push`", "gh pr view $PR", "gh pr view ${PR}", 'gh pr view "$(git push)"', 'gh pr view "`id`"'], "$");
    expectDenied(["(gh pr view)", "gh pr view <(git push)"]);
  });

  test("environment variable prefixes are denied", () => {
    expectDenied(["GH_HOST=evil.example gh api user", "GH_DEBUG=api gh pr list", "env gh pr list"]);
    expect(checkSupervisorBash("GH_DEBUG=api gh pr list")).toContain("without environment variables");
  });

  test("globs, braces and other shell syntax are denied", () => {
    expectDenied(["gh pr view *", "gh api repos/x/y?a=1", "gh pr view {1,2}", "gh pr view ~", "gh pr view 1 # comment", "gh pr view =ls", "gh pr view 'unclosed"]);
  });
});

test("ghWords splits plain and quoted words", () => {
  expect(ghWords(`gh api 'a b' "c d" e'f'"g"`)).toEqual(["gh", "api", "a b", "c d", "efg"]);
  expect(ghWords("gh api repos/{owner}/{repo}")).toEqual(["gh", "api", "repos/{owner}/{repo}"]);
  expect(typeof ghWords("gh pr view; ls")).toBe("string");
});
