use indexmap::IndexMap;
use serde_json::{Map, Value, json};

use super::periods::{
    check_range, clip_range, cut_range, is_inside, join_ranges, list_months, list_years, overlaps,
};
use super::records::{drop_folded, join_records, list_counted_ranges, pick_later, record_range};
use super::segments::{read_list, read_segments};
use crate::Error;
use crate::datasets::Dataset;
use crate::session::Session;
use crate::text::compact;
use crate::values::{
    drop_duplicates, field, get, is_equal, is_truthy, list_items, try_any, try_filter,
};

fn is_within(record: &Value, span: &Value) -> Result<bool, Error> {
    let out = try_any(&list_counted_ranges(record)?, |days| {
        Ok(!is_inside(days, span)?)
    })?;
    Ok(!out)
}

fn is_cut_by(record: &Value, span: &Value) -> Result<bool, Error> {
    let touches = try_any(&list_counted_ranges(record)?, |days| overlaps(days, span))?;
    Ok(touches && !is_within(record, span)?)
}

fn group_key(metric: &Value, entity: Option<&Value>) -> Result<String, Error> {
    let entity = entity
        .filter(|entity| is_truthy(Some(entity)))
        .cloned()
        .unwrap_or_else(|| json!(""));
    compact(&json!([metric, entity]))
}

fn group_records(records: &[Value]) -> Result<IndexMap<String, Vec<Value>>, Error> {
    let mut groups: IndexMap<String, Vec<Value>> = IndexMap::new();
    for record in records {
        let key = group_key(field(record, "metric")?, get(record, "entity")?)?;
        groups.entry(key).or_default().push(record.clone());
    }
    Ok(groups)
}

fn keep_latest_per_period(records: &[Value]) -> Result<Vec<Value>, Error> {
    let mut by_period: IndexMap<String, Value> = IndexMap::new();
    for record in records {
        let period = compact(field(record, "period")?)?;
        let chosen = match by_period.get(&period) {
            Some(own) => pick_later(own, record)?.clone(),
            None => record.clone(),
        };
        by_period.insert(period, chosen);
    }
    Ok(by_period.into_values().collect())
}

fn list_collected(segments: &[Value], span: &Value) -> Result<Vec<Value>, Error> {
    let mut parts = Vec::new();
    for segment in segments {
        for item in read_list(segment, "coverage")? {
            parts.extend(clip_range(field(&item, "range")?, span)?);
        }
    }
    join_ranges(parts)
}

// A period joined with days out of the range cannot be told apart, so it is not covered.
fn compute_coverage(
    collected: &[Value],
    cut: &[Value],
    metric: &Value,
    span: &Value,
) -> Result<Value, Error> {
    let mut covered = collected.to_vec();
    for record in cut.iter().filter(|one| one.get("metric") == Some(metric)) {
        let days = record_range(record)?;
        let parts = covered.iter().map(|span| cut_range(span, &days));
        covered = parts.collect::<Result<Vec<_>, Error>>()?.concat();
    }
    let whole = covered.len() == 1 && is_equal(&covered[0], span);
    let status = if whole {
        "known"
    } else if covered.is_empty() {
        "unknown"
    } else {
        "partial"
    };
    Ok(json!({ "covered": covered, "status": status }))
}

fn list_entities(query: &Value, records: &[Value], metric: &Value) -> Result<Vec<Value>, Error> {
    let mine = records
        .iter()
        .filter(|record| record.get("metric") == Some(metric));
    let found =
        drop_duplicates(mine.map(|record| record.get("entity").cloned().unwrap_or(Value::Null)));
    Ok(match query.get("entities") {
        Some(asked) if !asked.is_null() => list_items(asked)?,
        _ if found.is_empty() => vec![Value::Null],
        _ => found,
    })
}

fn is_observed(dataset: &Dataset, metric: &Value) -> Result<bool, Error> {
    if metric.is_array() || metric.is_object() {
        return Err(Error::Invalid);
    }
    Ok(metric
        .as_str()
        .is_some_and(|metric| dataset.observed.contains(metric)))
}

fn build_result(
    dataset: &Dataset,
    groups: &IndexMap<String, Vec<Value>>,
    (metric, entity): (&Value, Value),
    coverage: &Value,
) -> Result<Value, Error> {
    let group = groups
        .get(&group_key(metric, Some(&entity))?)
        .cloned()
        .unwrap_or_default();
    let counted = if is_observed(dataset, metric)? {
        keep_latest_per_period(&group)?
    } else {
        group
    };
    let mut out = Map::new();
    out.insert("metric".into(), metric.clone());
    if !entity.is_null() {
        out.insert("entity".into(), entity);
    }
    if !counted.is_empty() {
        let value = field(&join_records(&counted)?, "value")?.clone();
        if !value.is_null() {
            out.insert("value".into(), value);
        }
    }
    out.extend(coverage.as_object().cloned().unwrap_or_default());
    Ok(Value::Object(out))
}

pub(crate) fn query_range(
    session: &Session<'_>,
    dataset: &Dataset,
    query: &Value,
) -> Result<Vec<Value>, Error> {
    let span = check_range(query.get("range"))?;
    let account = match query.get("account") {
        None | Some(Value::Null) => json!("unassigned"),
        Some(account) => account.clone(),
    };
    let ids = [list_months(&span)?, list_years(&span)?].concat();
    let segments: Vec<Value> = read_segments(session, dataset, &account, &ids)?
        .into_iter()
        .map(|(_, segment)| segment)
        .collect();
    let mut records = Vec::new();
    for segment in &segments {
        records.extend(read_list(segment, "records")?);
    }
    let counted = drop_folded(records)?;
    let records = try_filter(counted.iter().cloned(), |record| is_within(record, &span))?;
    let cut = try_filter(counted, |record| is_cut_by(record, &span))?;
    let groups = group_records(&records)?;
    let collected = list_collected(&segments, &span)?;
    let mut results = Vec::new();
    for metric in list_items(field(query, "metrics")?)? {
        let coverage = compute_coverage(&collected, &cut, &metric, &span)?;
        for entity in list_entities(query, &records, &metric)? {
            results.push(build_result(
                dataset,
                &groups,
                (&metric, entity),
                &coverage,
            )?);
        }
    }
    Ok(results)
}
