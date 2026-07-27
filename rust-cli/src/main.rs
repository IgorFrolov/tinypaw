mod config;
mod gateway;

use std::env;
use std::io::{self, Write};

use anyhow::{Result, bail};
use config::Settings;
use gateway::{GatewayClient, SessionSummary};
use uuid::Uuid;

const USAGE: &str = r#"tinypaw-rs

Usage:
  tinypaw-rs chat [--session <id>]
  tinypaw-rs run <prompt> [--session <id>]
  tinypaw-rs session list
  tinypaw-rs session show <id>
  tinypaw-rs skill list
  tinypaw-rs skill get <name>
  tinypaw-rs skill put <name> [content]
  tinypaw-rs doctor

The tinypaw HTTPS gateway must be running before using commands."#;

fn main() {
    dotenvy::dotenv().ok();
    match run() {
        Ok(exit_code) => std::process::exit(exit_code),
        Err(error) => {
            eprintln!("Error: {error}");
            std::process::exit(1);
        }
    }
}

fn run() -> Result<i32> {
    let args = env::args().skip(1).collect::<Vec<_>>();
    let command = args.first().map(String::as_str);
    let command_args = args.get(1..).unwrap_or_default();

    match command {
        Some("run") => run_command(command_args)?,
        Some("chat") => chat_command(command_args)?,
        Some("session") => session_command(command_args)?,
        Some("skill") => skill_command(command_args)?,
        Some("doctor") => return doctor_command(),
        Some("help" | "--help" | "-h") | None => println!("{USAGE}"),
        Some(command) => bail!("UNKNOWN_COMMAND:{command}"),
    }
    Ok(0)
}

fn gateway_client() -> Result<(Settings, GatewayClient)> {
    let settings = Settings::from_env()?;
    let gateway = GatewayClient::new(&settings)?;
    Ok((settings, gateway))
}

fn run_command(args: &[String]) -> Result<()> {
    let (session_id, rest) = extract_option(args, "--session")?;
    let prompt = rest.join(" ").trim().to_owned();
    if prompt.is_empty() {
        bail!("PROMPT_REQUIRED");
    }

    let (_, gateway) = gateway_client()?;
    let accepted = submit_turn(&gateway, session_id.as_deref(), &prompt)?;
    print_streamed_result(&gateway, &accepted.events_url)?;
    println!("Session: {}", accepted.session_id);
    Ok(())
}

fn chat_command(args: &[String]) -> Result<()> {
    let (provided_session_id, _) = extract_option(args, "--session")?;
    let session_id = provided_session_id.unwrap_or_else(|| format!("sess_{}", Uuid::new_v4()));
    let (_, gateway) = gateway_client()?;
    let stdin = io::stdin();
    let mut prompt = String::new();

    println!("Session: {session_id}");
    println!("Submit an empty line or press Ctrl-D to exit.");

    loop {
        print!("> ");
        io::stdout().flush()?;
        prompt.clear();
        if stdin.read_line(&mut prompt)? == 0 || prompt.trim().is_empty() {
            break;
        }
        match submit_turn(&gateway, Some(&session_id), prompt.trim())
            .and_then(|accepted| print_streamed_result(&gateway, &accepted.events_url))
        {
            Ok(()) => {}
            Err(error) => eprintln!("Error: {error}"),
        }
    }
    Ok(())
}

fn print_streamed_result(gateway: &GatewayClient, events_url: &str) -> Result<()> {
    let mut streamed_text = String::new();
    let result = gateway.wait_for_result(events_url, |delta| {
        print!("{delta}");
        io::stdout().flush()?;
        streamed_text.push_str(delta);
        Ok(())
    })?;

    if streamed_text.is_empty() {
        println!("{result}");
    } else {
        if !streamed_text.ends_with(&result) {
            println!();
            print!("{result}");
        }
        println!();
    }
    Ok(())
}

fn submit_turn(
    gateway: &GatewayClient,
    session_id: Option<&str>,
    prompt: &str,
) -> Result<gateway::TurnAccepted> {
    let accepted = gateway.submit_turn(prompt, session_id)?;
    println!(
        "Processing job {} (turn {})...",
        accepted.job_id, accepted.turn_id
    );
    Ok(accepted)
}

fn session_command(args: &[String]) -> Result<()> {
    let (_, gateway) = gateway_client()?;
    match args.first().map(String::as_str) {
        Some("list") => {
            let sessions = gateway.list_sessions()?;
            if sessions.is_empty() {
                println!("No sessions.");
            } else {
                print_sessions(&sessions);
            }
        }
        Some("show") if args.get(1).is_some() => {
            let session = gateway.get_session(&args[1])?;
            println!("{}", serde_json::to_string_pretty(&session)?);
        }
        _ => bail!("USAGE: session list | session show <id>"),
    }
    Ok(())
}

fn skill_command(args: &[String]) -> Result<()> {
    let (_, gateway) = gateway_client()?;
    match args.first().map(String::as_str) {
        Some("list") => {
            let skills = gateway.list_skills()?;
            if skills.is_empty() {
                println!("No skills.");
            } else {
                println!("{}", skills.join("\n"));
            }
        }
        Some("get") if args.get(1).is_some() => {
            println!("{}", gateway.get_skill(&args[1])?);
        }
        Some("put") if args.get(1).is_some() => {
            let name = &args[1];
            let mut content = args[2..].join(" ").trim().to_owned();
            if content.is_empty() {
                print!("Content for \"{name}\": ");
                io::stdout().flush()?;
                io::stdin().read_line(&mut content)?;
                content = content.trim().to_owned();
            }
            if content.is_empty() {
                bail!("SKILL_CONTENT_REQUIRED");
            }
            gateway.put_skill(name, &content)?;
            println!("Stored skill: {name}");
        }
        _ => {
            bail!("USAGE: skill list | skill get <name> | skill put <name> [content]")
        }
    }
    Ok(())
}

fn doctor_command() -> Result<i32> {
    let settings = Settings::from_env()?;
    let gateway = GatewayClient::new(&settings)?;
    let checks = vec![
        (
            "Gateway endpoint".to_owned(),
            settings.gateway_url.to_string(),
        ),
        (
            "Gateway API token".to_owned(),
            if settings.gateway_api_token.is_some() {
                "OK"
            } else {
                "MISSING"
            }
            .to_owned(),
        ),
        (
            "Gateway health".to_owned(),
            match gateway.health() {
                Ok(()) => "OK".to_owned(),
                Err(error) => format!("FAIL: {error}"),
            },
        ),
    ];

    print_table("Check", "Status", &checks);
    Ok(
        if checks
            .iter()
            .any(|(_, status)| status.starts_with("FAIL") || status == "MISSING")
        {
            1
        } else {
            0
        },
    )
}

fn extract_option(args: &[String], option: &str) -> Result<(Option<String>, Vec<String>)> {
    let Some(index) = args.iter().position(|argument| argument == option) else {
        return Ok((None, args.to_vec()));
    };
    let Some(value) = args.get(index + 1) else {
        bail!("VALUE_REQUIRED:{option}");
    };
    let rest = args
        .iter()
        .enumerate()
        .filter(|(item_index, _)| *item_index != index && *item_index != index + 1)
        .map(|(_, value)| value.clone())
        .collect();
    Ok((Some(value.clone()), rest))
}

fn print_sessions(sessions: &[SessionSummary]) {
    let rows = sessions
        .iter()
        .map(|session| {
            vec![
                session.id.clone(),
                session.status.clone(),
                session.version.clone(),
                session.formatted_updated_at(),
            ]
        })
        .collect::<Vec<_>>();
    print_grid(&["id", "status", "version", "updatedAt"], &rows);
}

fn print_table(left_header: &str, right_header: &str, rows: &[(String, String)]) {
    let rows = rows
        .iter()
        .map(|(left, right)| vec![left.clone(), right.clone()])
        .collect::<Vec<_>>();
    print_grid(&[left_header, right_header], &rows);
}

fn print_grid(headers: &[&str], rows: &[Vec<String>]) {
    let widths = headers
        .iter()
        .enumerate()
        .map(|(index, header)| {
            rows.iter()
                .filter_map(|row| row.get(index))
                .map(String::len)
                .fold(header.len(), usize::max)
        })
        .collect::<Vec<_>>();
    let render = |values: Vec<&str>| {
        println!(
            "| {} |",
            values
                .iter()
                .enumerate()
                .map(|(index, value)| { format!("{value:<width$}", width = widths[index]) })
                .collect::<Vec<_>>()
                .join(" | ")
        );
    };

    render(headers.to_vec());
    println!(
        "|-{}-|",
        widths
            .iter()
            .map(|width| "-".repeat(*width))
            .collect::<Vec<_>>()
            .join("-|-")
    );
    for row in rows {
        render(row.iter().map(String::as_str).collect());
    }
}

#[cfg(test)]
mod tests {
    use super::extract_option;

    #[test]
    fn extracts_session_option_from_any_position() {
        let args = vec![
            "hello".to_owned(),
            "--session".to_owned(),
            "known".to_owned(),
            "world".to_owned(),
        ];
        let (session, rest) = extract_option(&args, "--session").unwrap();
        assert_eq!(session.as_deref(), Some("known"));
        assert_eq!(rest, ["hello", "world"]);
    }

    #[test]
    fn reports_a_missing_option_value() {
        let error = extract_option(&["--session".to_owned()], "--session").unwrap_err();
        assert_eq!(error.to_string(), "VALUE_REQUIRED:--session");
    }
}
