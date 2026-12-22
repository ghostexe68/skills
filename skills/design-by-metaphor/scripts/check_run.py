#!/usr/bin/env python3
"""Validate a compact design-run record from stdin. No files or network."""
import json
import sys


def key(value):
    if not isinstance(value, str) or not value.strip():
        raise ValueError("требуется непустая строка")
    return " ".join(value.split())


def check(data):
    brief, version = key(data["brief"]), key(data["version"])
    if brief == version:
        raise ValueError("различай задание и проверяемый образец")
    lead = key(data["lead"]).casefold()
    assignments = data["work"]
    if not isinstance(assignments, list) or not assignments:
        raise ValueError("нет поручений")
    authors, creators, inventors, reviewers = set(), set(), set(), set()
    stages = data["stages"]
    if not isinstance(stages, list) or len(stages) != 10:
        raise ValueError("требуются десять пар «результат и применение»")
    outcomes = set()
    for i, stage in enumerate(stages, 1):
        if not isinstance(stage, list) or len(stage) != 2:
            raise ValueError(f"неполная запись этапа {i}")
        outcomes.add(tuple(key(x).casefold() for x in stage))
    makers = set()
    problems = []
    if len(outcomes) != 10:
        problems.append("повтор записи этапа, проверь вклад каждого")
    for i, row in enumerate(assignments, 1):
        if not isinstance(row, list) or len(row) != 6:
            raise ValueError(f"в поручении {i} требуется шесть полей")
        role, who, context, source, result, decision = map(key, row)
        who = who.casefold()
        if role not in {"author", "inventor", "maker", "reviewer"}:
            raise ValueError(f"неизвестная роль в поручении {i}")
        if who == lead and role != "maker":
            problems.append("ведущий не может быть собственным независимым участником")
        if role in {"inventor", "author"} and who in creators:
            problems.append(f"участник {i} уже участвовал в создании решения")
        if reviewers and role != "reviewer":
            problems.append("после проверки были изменения, нужна проверка последней версии")
        if role == "maker":
            makers.add(who)
        if role != "maker" and context != "clean":
            problems.append(f"нет чистого контекста в поручении {i}")
        if role in {"author", "inventor"} and source != brief:
            problems.append(f"проверь актуальность задания {i}")
        if role == "reviewer":
            reviewers.add(who)
            if source != version:
                problems.append(f"вердикт {i} относится к другой версии")
            if decision != "pass":
                problems.append(f"нет приёмки по поручению {i}")
        else:
            creators.add(who)
            if role == "author":
                authors.add(who)
            if role == "inventor":
                inventors.add(who)
    if lead not in makers:
        problems.append("нет записи о сборке результата ведущим")
    if len(authors) < 2:
        problems.append("нужны разные авторы двух концепций")
    if not inventors or authors & inventors:
        problems.append("нет отдельного свежего изобретателя")
    if not reviewers or reviewers & creators:
        problems.append("нет независимой проверки итогового образца")
    # A case used in a design decision can only count as regression evidence.
    seen = data["seen"]
    if not isinstance(seen, list) or not seen:
        raise ValueError("перечисли исходные и использованные при выборе случаи")
    known = {key(case).casefold() for case in seen}
    test = data["new_case"]
    if key(test["case"]).casefold() in known:
        problems.append("случай уже влиял на выбор")
    if key(test["version"]) != version:
        problems.append("новое испытание относится к другой версии")
    if key(test["verdict"]) != "pass" or not key(test["evidence"]):
        problems.append("новый случай не прошёл испытание")
    if data["critical_open"] is not False:
        problems.append("критические дефекты не закрыты или статус неизвестен")
    return problems


def load_unique(pairs):
    obj = {}
    for k, v in pairs:
        if k in obj:
            raise ValueError("повтор ключа в записи")
        obj[k] = v
    return obj


def main():
    try:
        errors = check(json.load(sys.stdin, object_pairs_hook=load_unique))
    except (KeyError, ValueError, TypeError) as exc:
        print(f"Неполная или некорректная запись — {exc}", file=sys.stderr)
        return 2
    if errors:
        print("\n".join(errors), file=sys.stderr)
        return 1
    print("Связи в записи согласованы. Содержание и реальность испытаний проверь отдельно.")
    return 0


if __name__ == "__main__":
    sys.exit(main())
